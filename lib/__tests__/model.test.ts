import { describe, expect, it } from "vitest";
import {
  CabinetConfig,
  DEFAULT_CONFIG,
  KERF,
  MAX_PART_LENGTH,
  SHEET_LENGTH,
  SHEET_MARGIN,
  SHEET_WIDTH,
  SHEET_MATERIALS,
  depthOption,
  rugGrooveDepth,
  cabineoPositions,
} from "../config";
import {
  buildCabinetModel,
  cabineoPocketContour,
  CircleOp,
  RectOp,
} from "../model";
import { nestPanels } from "../nesting";
import { panelContour, panelContourInBedFrame, placementContour, placementOps, sheetToDxf } from "../dxf";
import { estimateMachining, MACHINE } from "../costing";
import { decodeConfig, encodeConfig, normalizeConfig } from "../storage";

/** Acceptatiekast: 1800 × 2000 × ~398, 4 kolommen × 5 rijen. */
const ACCEPT: CabinetConfig = {
  ...DEFAULT_CONFIG,
  depth: depthOption(3),
  width: 1800,
  height: 2000,
  columns: 4,
  rows: 5,
  base: "geen",
  cellFills: {},
};

describe("parametrisch model (acceptatiecriterium 1)", () => {
  const model = buildCabinetModel(ACCEPT);

  it("genereert het juiste aantal panelen", () => {
    const staanders = model.panels.filter((p) => p.type === "staander");
    const planken = model.panels.filter((p) => p.type === "plank");
    expect(staanders).toHaveLength(5); // 4 kolommen → 5 staanders
    expect(planken).toHaveLength(4 * 6); // 5 rijen → 6 plankniveaus per kolom
  });

  it("dado-posities in staander en plankposities kloppen wederzijds", () => {
    const staander = model.panels.find((p) => p.id === "S2")!; // binnenstaander
    const dados = staander.ops.filter(
      (op): op is RectOp => op.kind === "rect" && op.layer === "DADO_7MM",
    );
    // Binnenstaander: dado's aan beide zijden op elk plankniveau.
    expect(dados).toHaveLength(2 * 6);

    const plankYs = new Set(
      model.panels
        .filter((p) => p.type === "plank")
        .map((p) => Math.round(p.place.y * 10) / 10),
    );
    for (const dado of dados) {
      // Dado-onderkant (lokale x in de staander) = onderkant van de plank.
      expect(plankYs.has(Math.round(dado.x * 10) / 10)).toBe(true);
      // Breedte van de dado = plaatdikte.
      expect(dado.w).toBeCloseTo(ACCEPT.thickness, 5);
    }
  });

  it("plank steekt precies de dadodiepte in beide staanders", () => {
    const plank = model.panels.find((p) => p.type === "plank")!;
    expect(plank.length).toBeCloseTo(model.cellWidth + 14, 1);
    // Plank begint 7 mm binnen de staander.
    const col0Staander = model.panels.find((p) => p.id === "S1")!;
    expect(plank.place.x).toBeCloseTo(
      col0Staander.place.x + ACCEPT.thickness - 7,
      1,
    );
  });

  it("hoekinkepingen voor de blinde dado zitten aan de voorzijde", () => {
    const plank = model.panels.find((p) => p.type === "plank")!;
    expect(plank.notches).toHaveLength(2);
    for (const n of plank.notches) {
      expect(n.y + n.h).toBeCloseTo(plank.width, 5);
      expect(n.w).toBeCloseTo(7, 5);
    }
  });

  it("breedte-snapping: dichtbij een exacte strookvulling wordt stilletjes gesnapt", () => {
    // 5 planken van 477.6 + 4 freesbanen vullen 2420 exact → kastbreedte 1944.4.
    const near = buildCabinetModel({ ...ACCEPT, width: 1950 });
    expect(near.snap.snapped).toBe(true);
    expect(Math.abs(near.snappedWidth - 1950)).toBeLessThanOrEqual(12);
    const m = near.snap.shelvesPerStrip;
    expect(m * near.shelfPartLength + (m - 1) * KERF).toBeCloseTo(2420, 0);
  });

  it("breedte-snapping: ver van een strookgrens blijft de gevraagde maat staan", () => {
    expect(model.snap.snapped).toBe(false);
    expect(model.snappedWidth).toBe(1800);
    expect(model.snap.stripLeftover).toBeGreaterThan(0);
  });
});

describe("wissel dado ↔ cabineo (acceptatiecriterium 5)", () => {
  it("verandert bewerkingen én hardware consistent", () => {
    const dado = buildCabinetModel({ ...ACCEPT, joinery: "dado" });
    const cab = buildCabinetModel({ ...ACCEPT, joinery: "cabineo" });

    expect(
      dado.panels.some((p) => p.ops.some((o) => o.layer === "DADO_7MM")),
    ).toBe(true);
    expect(
      cab.panels.some((p) => p.ops.some((o) => o.layer === "DADO_7MM")),
    ).toBe(false);
    expect(
      cab.panels.some((p) => p.ops.some((o) => o.layer === "CABINEO_11MM")),
    ).toBe(true);

    expect(dado.hardware.some((h) => h.name.startsWith("Deuvel"))).toBe(true);
    expect(cab.hardware.some((h) => h.name.includes("Cabineo"))).toBe(true);
    expect(cab.hardware.some((h) => h.name.startsWith("Deuvel"))).toBe(false);

    // Cabineo-planken hebben geen tongen en geen inkepingen.
    const cabPlank = cab.panels.find((p) => p.type === "plank")!;
    expect(cabPlank.notches).toHaveLength(0);
    expect(cabPlank.length).toBeCloseTo(cab.cellWidth, 1);
  });
});

describe("nesting (acceptatiecriterium 2)", () => {
  const model = buildCabinetModel(ACCEPT);
  const nesting = nestPanels(model.panels);

  it("nest alle 18mm-onderdelen zonder fouten", () => {
    expect(nesting.errors).toHaveLength(0);
    const placed = nesting.sheets.flatMap((s) => s.placements).length;
    const parts = model.panels.filter((p) => p.material === "plaat18").length;
    expect(placed).toBe(parts);
  });

  it("respecteert plaatranden en freesbanen", () => {
    for (const sheet of nesting.sheets) {
      const byStrip = new Map<number, typeof sheet.placements>();
      for (const pl of sheet.placements) {
        expect(pl.x).toBeGreaterThanOrEqual(SHEET_MARGIN - 0.01);
        expect(pl.y).toBeGreaterThanOrEqual(SHEET_MARGIN - 0.01);
        expect(pl.x + pl.length).toBeLessThanOrEqual(SHEET_LENGTH - SHEET_MARGIN + 0.01);
        expect(pl.y + pl.width).toBeLessThanOrEqual(SHEET_WIDTH - SHEET_MARGIN + 0.01);
        const list = byStrip.get(pl.y) ?? [];
        list.push(pl);
        byStrip.set(pl.y, list);
      }
      // Freesbaan tussen opeenvolgende onderdelen in dezelfde strook.
      for (const list of byStrip.values()) {
        const sorted = [...list].sort((a, b) => a.x - b.x);
        for (let i = 1; i < sorted.length; i++) {
          const gap = sorted[i].x - (sorted[i - 1].x + sorted[i - 1].length);
          expect(gap).toBeGreaterThanOrEqual(KERF - 0.01);
        }
      }
    }
  });

  it("geen onderdeel langer dan 2420 mm", () => {
    for (const p of model.panels) {
      expect(p.length).toBeLessThanOrEqual(MAX_PART_LENGTH);
    }
  });

  it("berekent een plausibele yield", () => {
    expect(nesting.yieldPercent).toBeGreaterThan(40);
    expect(nesting.yieldPercent).toBeLessThanOrEqual(100);
  });
});

describe("dxf-output (acceptatiecriterium 3)", () => {
  const model = buildCabinetModel(ACCEPT);
  const nesting = nestPanels(model.panels);
  const dxf = sheetToDxf(nesting.sheets[0]);

  it("bevat header, lagen en gesloten polylines in mm (R12)", () => {
    expect(dxf).toContain("$ACADVER");
    expect(dxf).toContain("AC1009"); // R12: maximaal compatibel (ook Illustrator)
    expect(dxf).toContain("$INSUNITS");
    expect(dxf).toContain("CONTOUR");
    expect(dxf).toContain("DADO_7MM");
    expect(dxf).toContain("GRAVURE");
    expect(dxf).toContain("POLYLINE");
    expect(dxf).toContain("SEQEND");
    expect(dxf.trim().endsWith("EOF")).toBe(true);
  });

  it("boorlagen dragen de freesdiepte in de laagnaam", () => {
    const all = nesting.sheets.map((s) => sheetToDxf(s)).join("\n");
    // Staander: deuvelgat in de dadobodem, 15 mm diep.
    expect(all).toContain("BOOR_8MM_D15");
    // Plank: blind deuvelgat in het plankvlak, 10 mm diep — planken liggen
    // ondersteboven op het bed, dus dit is een eerste-zijde-laag.
    expect(all).toContain("BOOR_8MM_D10");
    expect(all).not.toContain("BOOR_8MM_D10_B");
    // Geen ongesuffixte boorlaag meer: dieptes mogen niet mengen.
    expect(all).not.toMatch(/^BOOR_8MM\r?$/m);
    expect(all).not.toMatch(/^BOOR_8MM_B\r?$/m);
  });

  it("cabineo-boutgaten: binnenstaanders doorlopend, buitenstaanders blind", () => {
    const cab = buildCabinetModel({ ...ACCEPT, joinery: "cabineo" });
    const cabNesting = nestPanels(cab.panels);
    const all = cabNesting.sheets.map((s) => sheetToDxf(s)).join("\n");
    expect(all).toContain("BOOR_5MM_DOOR");
    expect(all).toContain("BOOR_5MM_D8"); // buitenstaanders: blind, officiële diepte
    expect(all).toContain("CABINEO_11MM");

    // Geen doorlopend gat in een buitenwang (zichtbaar van buiten).
    const outerIds = ["S1", `S${ACCEPT.columns + 1}`];
    for (const id of outerIds) {
      const outer = cab.panels.find((p) => p.id === id)!;
      const holes = outer.ops.filter(
        (op): op is CircleOp => op.kind === "circle",
      );
      expect(holes.length).toBeGreaterThan(0);
      expect(holes.every((h) => !h.through)).toBe(true);
    }
    // Binnenstaander: wél doorlopend (uitgang afgedekt door de plank).
    const inner = cab.panels.find((p) => p.id === "S2")!;
    expect(
      inner.ops
        .filter((op): op is CircleOp => op.kind === "circle")
        .every((h) => h.through),
    ).toBe(true);
  });

  it("plankcontour heeft 8 punten (2 hoekinkepingen)", () => {
    const plank = model.panels.find((p) => p.type === "plank")!;
    const contour = panelContour(plank);
    expect(contour).toHaveLength(8);
    // Contour blijft binnen het onderdeel.
    for (const [x, y] of contour) {
      expect(x).toBeGreaterThanOrEqual(-0.01);
      expect(x).toBeLessThanOrEqual(plank.length + 0.01);
      expect(y).toBeGreaterThanOrEqual(-0.01);
      expect(y).toBeLessThanOrEqual(plank.width + 0.01);
    }
  });

  it("cabineo-pocket volgt het Lamello-maatblad (3 × Ø15 op 3,6/14,8/26)", () => {
    // Variant boor15: drie boringen Ø15 per pocket.
    const boor = buildCabinetModel({
      ...ACCEPT,
      joinery: "cabineo",
      cabineoVariant: "boor15",
    });
    const boorPlank = boor.panels.find((p) => p.type === "plank")!;
    const holes = boorPlank.ops.filter(
      (op): op is CircleOp => op.kind === "circle" && op.layer === "BOOR_15MM",
    );
    expect(holes.length).toBe(3 * 2 * 2); // 3 cirkels × 2 posities × 2 naden
    const leftXs = Array.from(
      new Set(
        holes
          .filter((h) => h.cx < boorPlank.length / 2)
          .map((h) => h.cx),
      ),
    ).sort((a, b) => a - b);
    expect(leftXs).toEqual([3.6, 14.8, 26]);
    for (const h of holes) expect(h.diameter).toBe(15);

    // Gefreesde varianten: exacte verenigingscontour van de drie cirkels.
    for (const variant of ["frees10", "frees12"] as const) {
      const contour = cabineoPocketContour(variant);
      const xs = contour.map(([x]) => x);
      const ys = contour.map(([, y]) => y);
      // Diepste punt = derde cirkel + straal (26 + 7,5), breedte = Ø15.
      expect(Math.max(...xs)).toBeCloseTo(33.5, 1);
      expect(Math.max(...ys)).toBeCloseTo(7.5, 1);
      expect(Math.min(...ys)).toBeCloseTo(-7.5, 1);
      // Aan de naadrand is de opening 2 × 6,6 breed.
      const first = contour[0];
      expect(first[0]).toBeCloseTo(0, 1);
      expect(Math.abs(first[1])).toBeCloseTo(6.6, 1);
    }
    // frees12 heeft rechte brugjes op y = ±6 tussen de cirkels.
    const f12 = cabineoPocketContour("frees12");
    expect(
      f12.some(([x, y]) => Math.abs(y - 6) < 0.05 && Math.abs(x - 8.1) < 0.1),
    ).toBe(true);
    expect(
      f12.some(([x, y]) => Math.abs(y - 6) < 0.05 && Math.abs(x - 10.3) < 0.1),
    ).toBe(true);
  });

  it("staandercontour is een rechthoek", () => {
    const staander = model.panels.find((p) => p.type === "staander")!;
    expect(panelContour(staander)).toHaveLength(4);
  });
});

describe("éénzijdig frezen", () => {
  it("planken hebben alle bewerkingen op de onderzijde (geen omklappen)", () => {
    const model = buildCabinetModel(ACCEPT); // default: rug geschroefd
    for (const p of model.panels.filter((x) => x.type === "plank")) {
      expect(p.machineSide).toBe("B");
      expect(p.ops.every((op) => op.side === "B")).toBe(true);
    }
  });

  it("cabineo-kast is volledig éénzijdig", () => {
    const cab = buildCabinetModel({ ...ACCEPT, joinery: "cabineo" });
    const cabNesting = nestPanels(cab.panels);
    const all = cabNesting.sheets.map((s) => sheetToDxf(s)).join("\n");
    expect(all).not.toMatch(/_B\r?$/m);
    // Boutgaten van linker- en rechtervak raken elkaar niet: verschillende
    // randafstanden per staanderzijde.
    const inner = cab.panels.find((p) => p.id === "S2")!;
    const edges = new Set(
      inner.ops
        .filter((op): op is CircleOp => op.kind === "circle")
        .map((op) => Math.min(op.cy, ACCEPT.depth - op.cy).toFixed(0)),
    );
    expect(edges.size).toBe(2);
  });

  it("alleen binnenstaanders met blinde dado's vergen een tweede zijde", () => {
    const model = buildCabinetModel(ACCEPT);
    for (const p of model.panels) {
      const twoSided = p.ops.some((op) => op.side !== p.machineSide);
      if (twoSided) {
        expect(p.type).toBe("staander");
        expect(["S1", `S${ACCEPT.columns + 1}`]).not.toContain(p.id);
      }
    }
  });

  it("rug in sponning geeft groeven, geschroefd geeft schroeven", () => {
    const spon = buildCabinetModel({ ...ACCEPT, rugMount: "sponning" });
    const schroef = buildCabinetModel({ ...ACCEPT, rugMount: "geschroefd" });
    expect(
      spon.panels.some((p) => p.ops.some((o) => o.layer === "RUG_SPONNING")),
    ).toBe(true);
    expect(
      schroef.panels.some((p) => p.ops.some((o) => o.layer === "RUG_SPONNING")),
    ).toBe(false);
    expect(schroef.hardware.some((h) => h.name.includes("Spaanplaatschroef"))).toBe(true);
    expect(spon.hardware.some((h) => h.name.includes("Spaanplaatschroef"))).toBe(false);
  });
});

describe("eigen kastdiepte", () => {
  it("diepte 200 mm nest in 5 stroken en respecteert de marges", () => {
    const model = buildCabinetModel({ ...ACCEPT, depth: 200 });
    const nesting = nestPanels(model.panels);
    expect(nesting.errors).toHaveLength(0);
    for (const p of model.panels.filter((x) => x.material === "plaat18")) {
      expect(p.width).toBeLessThanOrEqual(200);
    }
    // 5 stroken van 200 + 4 freesbanen = 1032 ≤ 1200.
    const ys = new Set(
      nesting.sheets.flatMap((s) => s.placements.map((pl) => pl.y)),
    );
    expect(ys.size).toBeLessThanOrEqual(5);
    for (const sheet of nesting.sheets) {
      for (const pl of sheet.placements) {
        expect(pl.y + pl.width).toBeLessThanOrEqual(SHEET_WIDTH - SHEET_MARGIN + 0.01);
      }
    }
  });

  it("cabineo-posities schalen mee bij ondiepe kasten", () => {
    const model = buildCabinetModel({ ...ACCEPT, depth: 200, joinery: "cabineo" });
    const inner = model.panels.find((p) => p.id === "S2")!;
    const cys = inner.ops
      .filter((op): op is CircleOp => op.kind === "circle")
      .map((op) => op.cy)
      .sort((a, b) => a - b);
    // Vier verdeelde posities (a, b, D−b, D−a), minimaal 20 mm uit elkaar.
    const unique = Array.from(new Set(cys));
    expect(unique.length).toBe(4);
    for (let i = 1; i < unique.length; i++) {
      expect(unique[i] - unique[i - 1]).toBeGreaterThanOrEqual(20);
    }
    expect(model.warnings.some((w) => w.includes("Cabineo"))).toBe(false);
  });

  it("waarschuwt wanneer de diepte te klein is voor cabineo", () => {
    const model = buildCabinetModel({ ...ACCEPT, depth: 130, joinery: "cabineo" });
    expect(model.warnings.some((w) => w.includes("Cabineo"))).toBe(true);
  });
});

describe("materiaal, cabineo-maat en kosten", () => {
  it("cabineo 12 boort 12 mm diep; dikke plaat geeft geen waarschuwing", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      joinery: "cabineo",
      cabineoSize: 12,
      materialId: "multiplex",
      nominalThickness: 21,
      thickness: 21,
    });
    const nesting = nestPanels(model.panels);
    const all = nesting.sheets.map((s) => sheetToDxf(s)).join("\n");
    expect(all).toContain("BOOR_5MM_D12");
    expect(model.warnings.some((w) => w.includes("Cabineo 12"))).toBe(false);
    expect(model.hardware.some((h) => h.name === "Lamello Cabineo 12")).toBe(true);
  });

  it("cabineo 12 op 18 mm plaat waarschuwt", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      joinery: "cabineo",
      cabineoSize: 12,
    });
    expect(model.warnings.some((w) => w.includes("Cabineo 12"))).toBe(true);
  });

  it("hpl gebruikt Ø5,5-boutgaten (eigen laag)", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      joinery: "cabineo",
      materialId: "hpl",
    });
    const staander = model.panels.find((p) => p.id === "S2")!;
    const holes = staander.ops.filter(
      (op): op is CircleOp => op.kind === "circle",
    );
    expect(holes.every((h) => h.layer === "BOOR_5_5MM")).toBe(true);
    expect(holes.every((h) => Math.abs(h.diameter - 5.5) < 0.01)).toBe(true);
  });

  it("machinetijd-schatting geeft plausibele waardes en rekent prijzen mee", () => {
    const model = buildCabinetModel(ACCEPT);
    const nesting = nestPanels(model.panels);
    const est = estimateMachining(model, nesting, MACHINE, 50);
    expect(est.minutes).toBeGreaterThan(10);
    expect(est.minutes).toBeLessThan(600);
    expect(est.contourMeters).toBeGreaterThan(10);
    expect(est.drillCount).toBeGreaterThan(0);
    expect(est.materialCost).toBe(nesting.sheets.length * 50);
    expect(est.totalCost).toBeCloseTo(est.machineCost + est.materialCost!, 1);

    // Zonder prijs: geen materiaal-/totaalprijs, wel machinetijd.
    const zonder = estimateMachining(model, nesting);
    expect(zonder.materialCost).toBeUndefined();
    expect(zonder.totalCost).toBeUndefined();
  });
});

describe("speelse indeling: planken weglaten", () => {
  it("weggelaten plank verdwijnt incl. dado's en de vakken versmelten", () => {
    const model = buildCabinetModel({ ...ACCEPT, omittedShelves: { "0:1:2": true } });
    const planken = model.panels.filter((p) => p.type === "plank");
    expect(planken).toHaveLength(4 * 6 - 1);

    const dadosOf = (id: string, side: "A" | "B") =>
      model.panels
        .find((p) => p.id === id)!
        .ops.filter(
          (o): o is RectOp => o.kind === "rect" && o.layer === "DADO_7MM" && o.side === side,
        );
    // S2 (i = 1): zijde A grenst aan kolom 1 (plank weg), zijde B aan kolom 0.
    expect(dadosOf("S2", "A")).toHaveLength(5);
    expect(dadosOf("S2", "B")).toHaveLength(6);
    // S3 (i = 2): zijde B grenst aan kolom 1.
    expect(dadosOf("S3", "B")).toHaveLength(5);
    expect(dadosOf("S3", "A")).toHaveLength(6);

    const col1 = model.cells.filter((c) => c.col === 1);
    expect(col1).toHaveLength(4);
    const merged = col1.find((c) => c.rowSpan === 2)!;
    expect(merged.row).toBe(1);
    const single = col1.find((c) => c.row === 0)!;
    expect(merged.h).toBeCloseTo(single.h * 2 + ACCEPT.thickness, 0);

    expect(model.ghostShelves).toHaveLength(1);
    expect(model.ghostShelves[0].key).toBe("0:1:2");
    // Tussenplanken zijn aantikbaar, boven-/onderplank niet.
    expect(planken.filter((p) => p.shelfKey).length).toBe(4 * 4 - 1);
  });
});

describe("vakhoogtes per kolom (plankverschuiving)", () => {
  it("verschuift plank en bijbehorende dado's in één kolom, andere kolommen niet", () => {
    const base = buildCabinetModel(ACCEPT);
    const model = buildCabinetModel({ ...ACCEPT, shelfOffsets: { "0:1:2": 80 } });
    const plankOf = (mdl: typeof base, key: string) =>
      mdl.panels.find((p) => p.shelfKey === key)!;
    expect(plankOf(model, "0:1:2").place.y).toBeCloseTo(plankOf(base, "0:1:2").place.y + 80, 1);
    // Buurkolom ongewijzigd.
    expect(plankOf(model, "0:2:2").place.y).toBeCloseTo(plankOf(base, "0:2:2").place.y, 1);

    // Dado in S2 (zijde A = kolom 1) volgt de plank; zijde B (kolom 0) niet.
    const s2 = model.panels.find((p) => p.id === "S2")!;
    const dadoXs = (side: "A" | "B") =>
      s2.ops
        .filter((o): o is RectOp => o.kind === "rect" && o.layer === "DADO_7MM" && o.side === side)
        .map((o) => Math.round(o.x * 10) / 10)
        .sort((a, b) => a - b);
    const plankY = Math.round(plankOf(model, "0:1:2").place.y * 10) / 10;
    expect(dadoXs("A")).toContain(plankY);
    expect(dadoXs("B")).not.toContain(plankY);

    // Vakken in kolom 1 veranderen mee van hoogte; som blijft gelijk.
    const col1 = model.cells.filter((c) => c.col === 1).sort((a, b) => a.row - b.row);
    const col1Base = base.cells.filter((c) => c.col === 1).sort((a, b) => a.row - b.row);
    expect(col1[1].h).toBeCloseTo(col1Base[1].h + 80, 1);
    expect(col1[2].h).toBeCloseTo(col1Base[2].h - 80, 1);
  });

  it("begrenst de verschuiving op de minimale vakhoogte", () => {
    const model = buildCabinetModel({ ...ACCEPT, shelfOffsets: { "0:0:1": 5000 } });
    const col0 = model.cells.filter((c) => c.col === 0);
    for (const c of col0) expect(c.h).toBeGreaterThanOrEqual(120 - 0.1);
    // Nesting blijft foutloos (planklengtes ongewijzigd).
    expect(nestPanels(model.panels).errors).toHaveLength(0);
  });
});

describe("voorkantprofiel", () => {
  it("golf: staanders krijgen eigen diepte, planken een gebogen contour binnen de strook", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      frontProfile: { type: "golf", amplitude: 80, periodes: 2 },
    });
    const staanders = model.panels.filter((p) => p.type === "staander");
    expect(new Set(staanders.map((s) => s.width)).size).toBeGreaterThan(1);
    for (const s of staanders) {
      expect(s.width).toBeLessThanOrEqual(ACCEPT.depth + 0.01);
      expect(s.width).toBeGreaterThanOrEqual(ACCEPT.depth - 80 - 0.1);
    }

    const plank = model.panels.find((p) => p.type === "plank")!;
    expect(plank.contour).toBeDefined();
    expect(plank.width).toBeLessThanOrEqual(ACCEPT.depth + 0.01);
    // Uiteinden sluiten aan op de staanderdiepte (inkeping = diepte − 34).
    const s1 = model.panels.find((p) => p.id === "S1")!;
    const s2 = model.panels.find((p) => p.id === "S2")!;
    const c = plank.contour!;
    const leftTop = Math.max(...c.filter(([x]) => Math.abs(x) < 0.01).map(([, y]) => y));
    const rightTop = Math.max(
      ...c.filter(([x]) => Math.abs(x - plank.length) < 0.01).map(([, y]) => y),
    );
    expect(Math.abs(leftTop - (s1.width - 34))).toBeLessThan(5);
    expect(Math.abs(rightTop - (s2.width - 34))).toBeLessThan(5);

    // Nesting blijft foutloos; DXF-contour van de ondersteboven liggende
    // plank is over de korte zijde gespiegeld.
    const nesting = nestPanels(model.panels);
    expect(nesting.errors).toHaveLength(0);
    const bed = panelContourInBedFrame(plank);
    expect(
      bed.some(
        ([x, y]) => Math.abs(x - plank.length) < 0.01 && Math.abs(y - leftTop) < 0.01,
      ),
    ).toBe(true);
  });

  it("amplitude wordt begrensd zodat de kast minimaal 120 mm diep blijft", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      frontProfile: { type: "schuin", amplitude: 500, periodes: 1 },
    });
    expect(model.warnings.some((w) => w.includes("Profielamplitude"))).toBe(true);
    for (const s of model.panels.filter((p) => p.type === "staander")) {
      expect(s.width).toBeGreaterThanOrEqual(120 - 0.1);
    }
  });
});

describe("achterzijde: scheve muur en muurplint", () => {
  it("verloop achter: staanders korter naar één kant, planken met schuine achterrand, naden blijven kloppen", () => {
    const model = buildCabinetModel({ ...ACCEPT, backTaper: { left: 0, right: 40 } });
    const s1 = model.panels.find((p) => p.id === "S1")!;
    const s5 = model.panels.find((p) => p.id === "S5")!;
    expect(s1.width).toBeCloseTo(ACCEPT.depth, 0);
    expect(s5.width).toBeCloseTo(ACCEPT.depth - 40, 0);
    expect(s5.place.z).toBeCloseTo(40, 0);
    // Plank: schuine achterrand → contour, breedte ≤ D.
    const plank = model.panels.find((p) => p.type === "plank")!;
    expect(plank.contour).toBeDefined();
    expect(plank.width).toBeLessThanOrEqual(ACCEPT.depth + 0.01);
    // Deuvelgat plank (globaal) valt samen met deuvelgat in de dadobodem van S2.
    const s2 = model.panels.find((p) => p.id === "S2")!;
    const s2Holes = s2.ops
      .filter((o): o is CircleOp => o.kind === "circle" && o.side === "A")
      .map((o) => Math.round((o.cy + s2.place.z) * 10) / 10);
    const plankRightHole = plank.ops.filter(
      (o): o is CircleOp => o.kind === "circle",
    )[1];
    const gPlank = Math.round((plankRightHole.cy + plank.place.z) * 10) / 10;
    expect(s2Holes).toContain(gPlank);
    expect(nestPanels(model.panels).errors).toHaveLength(0);
  });

  it("muurplint: inkeping achter-onder in staanders en ingekorte onderste planken", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      wallSkirting: { height: 100, depth: 20 },
    });
    const s1 = model.panels.find((p) => p.id === "S1")!;
    expect(s1.contour).toBeDefined();
    // Inkeping: 100 hoog × 20 diep aan de achterkant (lokaal y = 0).
    expect(s1.contour!.some(([x, y]) => Math.abs(x - 100) < 0.01 && Math.abs(y - 20) < 0.01)).toBe(true);
    // Onderste plank (y = 0 < 100) is 20 mm smaller, een hogere plank niet.
    const bottom = model.panels.find((p) => p.type === "plank" && p.place.y < 1)!;
    const higher = model.panels.find((p) => p.type === "plank" && p.place.y > 300)!;
    expect(bottom.width).toBeCloseTo(ACCEPT.depth - 20, 0);
    expect(bottom.place.z).toBeCloseTo(20, 0);
    expect(higher.width).toBeCloseTo(ACCEPT.depth, 0);
    // Dado van de onderste naad begint pas achter de inkeping.
    const bottomDado = s1.ops.find(
      (o): o is RectOp => o.kind === "rect" && o.layer === "DADO_7MM" && o.x < 1,
    )!;
    expect(bottomDado.y).toBeCloseTo(20, 0);
  });
});

describe("pootjes en kleur", () => {
  it("pootjes: romp verkort, 2 poten per staander, plaatsingen onder de staanders", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      base: "pootjes",
      feet: { type: "conisch", height: 120, size: 40, color: "#000000" },
    });
    expect(model.bodyBase).toBe(120);
    expect(model.feet).toHaveLength(2 * (ACCEPT.columns + 1));
    const s1 = model.panels.find((p) => p.id === "S1")!;
    expect(s1.place.y).toBe(120);
    expect(s1.length).toBeCloseTo(ACCEPT.height - 120, 0);
    for (const f of model.feet) {
      expect(f.place.h).toBe(120);
      expect(f.type).toBe("conisch");
    }
    expect(model.hardware.some((h) => h.name.startsWith("Pootje") && h.qty === 10)).toBe(true);
  });

  it("schuin profiel spiegelen draait de richting om", () => {
    const a = buildCabinetModel({
      ...ACCEPT,
      frontProfile: { type: "schuin", amplitude: 60, periodes: 1, mirror: false },
    });
    const b = buildCabinetModel({
      ...ACCEPT,
      frontProfile: { type: "schuin", amplitude: 60, periodes: 1, mirror: true },
    });
    const w = (m: typeof a, id: string) => m.panels.find((p) => p.id === id)!.width;
    expect(w(a, "S1")).toBeGreaterThan(w(a, "S5"));
    expect(w(b, "S1")).toBeLessThan(w(b, "S5"));
    expect(w(a, "S1")).toBeCloseTo(w(b, "S5"), 0);
  });
});

describe("kolombreedtes en volledige achterwand", () => {
  it("staander verschuiven verandert de planklengtes van beide buurkolommen", () => {
    const base = buildCabinetModel(ACCEPT);
    const model = buildCabinetModel({ ...ACCEPT, columnOffsets: { "1": 60 } });
    const s2 = model.panels.find((p) => p.id === "S2")!;
    expect(s2.place.x).toBeCloseTo(base.panels.find((p) => p.id === "S2")!.place.x + 60, 1);
    expect(s2.staanderKey).toBe("col:1");
    const plankLen = (mdl: typeof base, col: number) =>
      mdl.panels.find((p) => p.type === "plank" && Math.abs(p.place.x - (mdl.panels.find((s) => s.id === `S${col + 1}`)!.place.x + ACCEPT.thickness - 7)) < 0.6)!.length;
    expect(plankLen(model, 0)).toBeCloseTo(plankLen(base, 0) + 60, 1);
    expect(plankLen(model, 1)).toBeCloseTo(plankLen(base, 1) - 60, 1);
    expect(plankLen(model, 2)).toBeCloseTo(plankLen(base, 2), 1);
    // Buitenstaanders vast, totale breedte gelijk.
    expect(model.panels.find((p) => p.id === "S1")!.place.x).toBe(0);
    expect(model.snappedWidth).toBe(base.snappedWidth);
    expect(nestPanels(model.panels).errors).toHaveLength(0);
  });

  it("kolombreedte wordt begrensd op de minimale vakbreedte", () => {
    const model = buildCabinetModel({ ...ACCEPT, columnOffsets: { "1": -5000, "2": 5000 } });
    for (const c of model.cells) expect(c.w).toBeGreaterThanOrEqual(150 - 0.1);
  });

  it("samengevoegd vak krijgt precies één rugpaneel over de volle hoogte", () => {
    // Kolom 0: rij 0 heeft standaard een rug; plank tussen rij 0 en 1 weg.
    const base = buildCabinetModel(ACCEPT);
    const model = buildCabinetModel({ ...ACCEPT, omittedShelves: { "0:0:1": true } });
    const rugsCol0 = (mdl: typeof base) =>
      mdl.panels.filter((p) => p.type === "rug" && p.place.x < 100);
    expect(rugsCol0(base)).toHaveLength(2); // hoekvak onder + hoekvak boven
    const merged = rugsCol0(model);
    expect(merged).toHaveLength(2);
    const bottom = merged.sort((a, b) => a.place.y - b.place.y)[0];
    const cellH = base.cells.find((c) => c.col === 0 && c.row === 0)!.h;
    expect(bottom.place.h).toBeCloseTo(2 * cellH + ACCEPT.thickness + ACCEPT.thickness, 0);
  });

  it("volledige achterwand: stukken ≤ 1200 mm breed met naden achter staanders, geheel gedekt", () => {
    const model = buildCabinetModel({ ...ACCEPT, rugMode: "volledig" });
    const rugs = model.panels.filter((p) => p.type === "rug").sort((a, b) => a.place.x - b.place.x);
    expect(rugs.length).toBeGreaterThanOrEqual(2);
    let x = 0;
    for (const r of rugs) {
      expect(r.place.x).toBeCloseTo(x, 1); // aansluitend
      expect(r.place.w).toBeLessThanOrEqual(1200 + 0.01);
      expect(r.place.h).toBeCloseTo(ACCEPT.height, 0);
      x = r.place.x + r.place.w;
    }
    expect(x).toBeCloseTo(model.snappedWidth, 1);
    // Naad ligt op een staanderhart.
    const seam = rugs[0].place.x + rugs[0].place.w;
    const centers = model.panels
      .filter((p) => p.type === "staander")
      .map((p) => p.place.x + ACCEPT.thickness / 2);
    expect(centers.some((c) => Math.abs(c - seam) < 0.6)).toBe(true);
    // Alle vakken tellen als rug; nesting van HDF foutloos.
    expect(model.cells.every((c) => c.fill === "rug")).toBe(true);
    const nesting = nestPanels(model.panels);
    expect(nesting.errors).toHaveLength(0);
    expect(nesting.hdfSheets.length).toBeGreaterThan(0);
    expect(model.hardware.some((h) => h.name.startsWith("HDF achterwand"))).toBe(true);
  });
});

describe("stabiliteit en modules", () => {
  it("waarschuwt zonder rug en zonder muurbevestiging", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      wallMount: false,
      cellFills: Object.fromEntries(
        Array.from({ length: 4 * 5 }, (_, i) => [
          `0:${i % 4}:${Math.floor(i / 4)}`,
          "open" as const,
        ]),
      ),
    });
    expect(model.warnings.some((w) => w.includes("schranken"))).toBe(true);
  });

  it("splitst hoge kasten in modules", () => {
    const model = buildCabinetModel({ ...ACCEPT, height: 3000 });
    expect(model.moduleCount).toBe(2);
    const staanders = model.panels.filter((p) => p.type === "staander");
    expect(staanders).toHaveLength(10);
    for (const s of staanders) {
      expect(s.length).toBeLessThanOrEqual(2420);
    }
  });

  it("maakt een kast tot de bruikbare plaatlengte uit één stuk", () => {
    const vol = buildCabinetModel({ ...ACCEPT, height: 2420 });
    expect(vol.moduleCount).toBe(1);
    const staanders = vol.panels.filter((p) => p.type === "staander");
    expect(Math.max(...staanders.map((s) => s.length))).toBe(2420);
    expect(vol.warnings.filter((w) => w.includes("plaatlengte"))).toHaveLength(0);
    expect(buildCabinetModel({ ...ACCEPT, height: 2421 }).moduleCount).toBe(2);
  });
});

/** Geen twee onderdelen op dezelfde plaat overlappen (incl. freesbaan). */
function expectNoOverlap(sheets: ReturnType<typeof nestPanels>["sheets"]) {
  for (const sheet of sheets) {
    const pls = sheet.placements;
    for (let i = 0; i < pls.length; i++) {
      for (let j = i + 1; j < pls.length; j++) {
        const a = pls[i];
        const b = pls[j];
        const sepX =
          a.x + a.length + KERF <= b.x + 0.01 || b.x + b.length + KERF <= a.x + 0.01;
        const sepY =
          a.y + a.width + KERF <= b.y + 0.01 || b.y + b.width + KERF <= a.y + 0.01;
        expect(sepX || sepY, `${a.panel.id} overlapt ${b.panel.id}`).toBe(true);
      }
      expect(pls[i].x + pls[i].length).toBeLessThanOrEqual(sheet.sheetLength - SHEET_MARGIN + 0.01);
      expect(pls[i].y + pls[i].width).toBeLessThanOrEqual(sheet.sheetWidth - SHEET_MARGIN + 0.01);
    }
  }
}

describe("slimmere nesting: variabele stroken, stapelen, restbreedte", () => {
  it("plaatst nooit overlappende onderdelen", () => {
    const configs: Partial<CabinetConfig>[] = [
      {},
      { base: "plint" },
      { depth: 200, base: "plint" },
      { backTaper: { left: 300, right: 0 }, base: "plint" },
      { omittedShelves: { "0:1:2": true, "0:2:3": true } },
      { columnOffsets: { "1": 80, "3": -60 }, rugMode: "volledig" },
    ];
    for (const patch of configs) {
      const nesting = nestPanels(buildCabinetModel({ ...ACCEPT, ...patch }).panels);
      expect(nesting.errors).toHaveLength(0);
      expectNoOverlap(nesting.sheets);
      expectNoOverlap(nesting.hdfSheets);
    }
  });

  it("gebruikt de restbreedte van een plaat voor de plint (diepte 200: 2 platen i.p.v. 3)", () => {
    const model = buildCabinetModel({ ...ACCEPT, depth: 200, base: "plint" });
    const nesting = nestPanels(model.panels);
    expect(nesting.sheets).toHaveLength(2);
    const plint = nesting.sheets
      .flatMap((s) => s.placements.map((pl) => ({ ...pl, sheet: s.index })))
      .find((pl) => pl.panel.type === "plint")!;
    // 5 stroken van 200 + freesbanen = 1032 → de plint ligt in de rest daarboven.
    expect(plint.y).toBeGreaterThanOrEqual(SHEET_MARGIN + 5 * 208 - 0.01);
    expect(plint.y + plint.width).toBeLessThanOrEqual(SHEET_WIDTH - SHEET_MARGIN + 0.01);
  });

  it("geeft smallere onderdelen een lage strook (verloop 300: 3 platen i.p.v. 4)", () => {
    const model = buildCabinetModel({ ...ACCEPT, backTaper: { left: 300, right: 0 } });
    const nesting = nestPanels(model.panels);
    expect(nesting.errors).toHaveLength(0);
    expect(nesting.sheets).toHaveLength(3);
    expect(nesting.yieldPercent).toBeGreaterThan(55);
  });

  it("stapelt rugpanelen van gewone vakken in de strook van een samengevoegd vak", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      omittedShelves: { "0:1:2": true },
      cellFills: { "0:1:1": "rug", "0:1:2": "rug", "0:2:1": "rug", "0:2:2": "rug", "0:3:1": "rug" },
    });
    const nesting = nestPanels(model.panels);
    expect(nesting.hdfSheets).toHaveLength(1);
    const pls = nesting.hdfSheets[0].placements;
    const merged = pls.reduce((a, b) => (b.width > a.width ? b : a));
    // Minstens één gewoon rugpaneel ligt gestapeld boven een ander (zelfde x, hogere y).
    const stacked = pls.some((a) => pls.some((b) => b !== a && b.x === a.x && b.y > a.y));
    expect(stacked).toBe(true);
    // Strookhoogte volgt het samengevoegde vak; alles binnen één strook + evt. lage strook.
    expect(nesting.hdfSheets[0].strips[0].height).toBeCloseTo(merged.width, 1);
    expectNoOverlap(nesting.hdfSheets);
  });

  it("kiest best-fit: de laatste plaat houdt een bruikbare reststrook over", () => {
    const nesting = nestPanels(buildCabinetModel({ ...ACCEPT, base: "plint" }).panels);
    const last = nesting.sheets[nesting.sheets.length - 1];
    expect(nesting.sheetCountFraction).toBeLessThan(nesting.sheets.length);
    expect(last.strips.every((st) => st.usedLength <= SHEET_LENGTH - 2 * SHEET_MARGIN + 0.01)).toBe(true);
  });
});

describe("plint: teruggelegd, vlak of eigen maat", () => {
  const minFrontOf = (model: ReturnType<typeof buildCabinetModel>) =>
    Math.min(...model.panels.filter((p) => p.type === "staander").map((p) => p.place.z + p.place.d));

  it("ligt standaard 40 mm terug", () => {
    const model = buildCabinetModel({ ...ACCEPT, base: "plint" });
    const plint = model.panels.find((p) => p.type === "plint")!;
    expect(plint.place.z + plint.place.d).toBeCloseTo(minFrontOf(model) - 40, 1);
  });

  it("kan vlak met de voorkant (0) en op eigen maat", () => {
    const flush = buildCabinetModel({ ...ACCEPT, base: "plint", plinthSetback: 0 });
    const pf = flush.panels.find((p) => p.type === "plint")!;
    expect(pf.place.z + pf.place.d).toBeCloseTo(minFrontOf(flush), 1);

    const eigen = buildCabinetModel({ ...ACCEPT, base: "plint", plinthSetback: 65 });
    const pe = eigen.panels.find((p) => p.type === "plint")!;
    expect(pe.place.z + pe.place.d).toBeCloseTo(minFrontOf(eigen) - 65, 1);
  });

  it("volgt het ondiepste punt bij een voorkantprofiel", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      base: "plint",
      plinthSetback: 0,
      frontProfile: { type: "bol", amplitude: 60, periodes: 2, mirror: false },
    });
    const plint = model.panels.find((p) => p.type === "plint")!;
    expect(plint.place.z + plint.place.d).toBeCloseTo(minFrontOf(model), 1);
    expect(minFrontOf(model)).toBeLessThan(ACCEPT.depth);
  });
});

describe("gedraaide onderdelen in de nesting", () => {
  const model = buildCabinetModel({
    ...ACCEPT,
    omittedShelves: { "0:1:2": true },
    cellFills: { "0:1:1": "rug", "0:1:2": "rug", "0:2:1": "rug", "0:2:2": "rug", "0:3:1": "rug" },
  });

  it("draait HDF-rugpanelen zodat ze naast een samengevoegd paneel op één plaat passen", () => {
    const nesting = nestPanels(model.panels);
    expect(nesting.hdfSheets).toHaveLength(1);
    const rotated = nesting.hdfSheets[0].placements.filter((pl) => pl.rotated);
    expect(rotated.length).toBeGreaterThan(0);
    for (const pl of rotated) {
      expect(pl.length).toBeCloseTo(pl.panel.width, 1);
      expect(pl.width).toBeCloseTo(pl.panel.length, 1);
    }
  });

  it("contour en bewerkingen van een gedraaid onderdeel liggen binnen de voetafdruk", () => {
    const nesting = nestPanels(model.panels, { allowRotation: true });
    for (const sheet of [...nesting.sheets, ...nesting.hdfSheets]) {
      for (const pl of sheet.placements) {
        const inside = (x: number, y: number) =>
          x >= pl.x - 0.01 && x <= pl.x + pl.length + 0.01 && y >= pl.y - 0.01 && y <= pl.y + pl.width + 0.01;
        for (const [x, y] of placementContour(pl)) expect(inside(x, y), `${pl.panel.id} contour`).toBe(true);
        for (const op of placementOps(pl)) {
          if (op.kind === "rect") {
            expect(inside(op.x, op.y), `${pl.panel.id} rect`).toBe(true);
            expect(inside(op.x + op.w, op.y + op.h), `${pl.panel.id} rect`).toBe(true);
          } else if (op.kind === "circle") {
            expect(inside(op.cx, op.cy), `${pl.panel.id} circle`).toBe(true);
          } else if (op.kind === "path") {
            for (const [x, y] of op.points) expect(inside(x, y), `${pl.panel.id} path`).toBe(true);
          } else {
            expect(inside(op.x, op.y), `${pl.panel.id} text`).toBe(true);
            if (pl.rotated) expect(op.rotation).toBe(90);
          }
        }
      }
    }
  });

  it("draait een 18mm-plank correct: dado-inkeping en boringen wisselen van as", () => {
    const plank = model.panels.find((p) => p.type === "plank")!;
    const flat = { panel: plank, x: 100, y: 50, length: plank.length, width: plank.width, rotated: false };
    const rot = { panel: plank, x: 100, y: 50, length: plank.width, width: plank.length, rotated: true };
    const circlesFlat = placementOps(flat).filter((o) => o.kind === "circle") as Extract<ReturnType<typeof placementOps>[number], { kind: "circle" }>[];
    const circlesRot = placementOps(rot).filter((o) => o.kind === "circle") as typeof circlesFlat;
    expect(circlesRot).toHaveLength(circlesFlat.length);
    // (x, y) → (W − y, x): een boring op relatieve (bx, by) komt op (W − by, bx).
    for (const c of circlesFlat) {
      const bx = c.cx - flat.x;
      const by = c.cy - flat.y;
      const match = circlesRot.find(
        (r) => Math.abs(r.cx - (rot.x + plank.width - by)) < 0.01 && Math.abs(r.cy - (rot.y + bx)) < 0.01,
      );
      expect(match, `boring ${bx},${by}`).toBeDefined();
    }
    // De DXF van een plaat met gedraaid onderdeel blijft geldig R12.
    const dxf = sheetToDxf({ index: 0, material: "plaat18", sheetLength: 2440, sheetWidth: 1220, placements: [rot], strips: [] });
    expect(dxf).toContain("AC1009");
    expect(dxf).toMatch(/\r?\n50\r?\n90/);
  });
});

describe("opslag: normaliseren en deellink", () => {
  it("vult een oude/onvolledige configuratie aan met standaardwaarden", () => {
    const c = normalizeConfig({ width: 1234, feet: { height: 120 }, cellFills: { "0:0:0": "rug" } });
    expect(c.width).toBe(1234);
    expect(c.plinthSetback).toBe(DEFAULT_CONFIG.plinthSetback);
    expect(c.feet.height).toBe(120);
    expect(c.feet.type).toBe(DEFAULT_CONFIG.feet.type);
    expect(c.cellFills["0:0:0"]).toBe("rug");
    expect(normalizeConfig(null)).toEqual(DEFAULT_CONFIG);
  });

  it("codeert alleen afwijkingen en decodeert terug naar dezelfde configuratie", () => {
    const config: CabinetConfig = {
      ...ACCEPT,
      width: 2222,
      omittedShelves: { "0:1:2": true },
      columnOffsets: { "1": 60 },
      frontProfile: { type: "golf", amplitude: 40, periodes: 3, mirror: true },
      rugColor: "#123456",
    };
    const encoded = encodeConfig(config);
    expect(encoded).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(decodeConfig(encoded)).toEqual(config);
    expect(encodeConfig(DEFAULT_CONFIG).length).toBeLessThan(encoded.length);
    expect(decodeConfig("dit is geen geldige link")).toBeNull();
  });
});

describe("betonplex, LED-verlichting en dichtvak", () => {
  it("betonplex is beschikbaar als nerfloos materiaal", () => {
    const b = SHEET_MATERIALS.find((m) => m.id === "betonplex")!;
    expect(b).toBeDefined();
    expect(b.diktes).toContain(18);
    expect(b.nerf).toBeFalsy();
    const model = buildCabinetModel({ ...ACCEPT, materialId: "betonplex" });
    expect(model.warnings.filter((w) => w.includes("materiaal"))).toHaveLength(0);
  });

  it("LED: groef en kabeldoorvoer in de planken, vrij van de verbindingen", () => {
    for (const joinery of ["dado", "cabineo"] as const) {
      const model = buildCabinetModel({
        ...ACCEPT,
        joinery,
        led: { enabled: true, side: "rechts", inbouw: true },
      });
      const planken = model.panels.filter((p) => p.type === "plank");
      for (const p of planken) {
        const holes = p.ops.filter((o) => o.kind === "circle" && o.layer === "BOOR_10MM") as CircleOp[];
        const grooves = p.ops.filter((o) => o.layer === "LED_GROEF_7MM");
        const isTop = p.place.y + p.place.h >= ACCEPT.height - 0.01;
        const isBottom = p.place.y <= 0.01;
        // Verticale doorvoer alleen in de bedrade kolom (hier: rechts).
        const maxX = Math.max(...planken.map((q) => q.place.x));
        const isDriverCol = Math.abs(p.place.x - maxX) < 0.01;
        expect(holes.length, `${p.id} doorvoer`).toBe(isDriverCol && !isTop ? 1 : 0);
        expect(grooves.length, `${p.id} groef`).toBe(isBottom ? 0 : 1);
        for (const h of holes) {
          expect(h.through).toBe(true);
          expect(h.cx).toBeGreaterThan(p.length / 2); // rechts
          expect(h.cy).toBeLessThan(40); // achter
        }
        // Groef start voorbij de Cabineo-pockets (≤ 33,5 mm vanaf het uiteinde).
        for (const g of grooves) {
          if (g.kind === "rect") {
            expect(g.x).toBeGreaterThanOrEqual(33.5);
            expect(g.x + g.w).toBeLessThanOrEqual(p.length - 33.5);
            expect(g.depth).toBe(7);
          }
        }
        // Geen overlap tussen doorvoer en Cabineo-pockets/dado-deuvels.
        for (const h of holes) {
          for (const o of p.ops) {
            if (o.kind === "circle" && o !== h) {
              const dist = Math.hypot(o.cx - h.cx, o.cy - h.cy);
              expect(dist, `${p.id}: ${o.layer} vs doorvoer`).toBeGreaterThan(o.diameter / 2 + 5);
            }
            if (o.kind === "path") {
              for (const [px, py] of o.points) {
                expect(Math.hypot(px - h.cx, py - h.cy), `${p.id}: pocket vs doorvoer`).toBeGreaterThan(5);
              }
            }
          }
        }
      }
      expect(model.hardware.some((h) => h.name.startsWith("LED-strip"))).toBe(true);
      expect(model.hardware.some((h) => h.name.startsWith("LED-driver"))).toBe(true);
      expect(nestPanels(model.panels).errors).toHaveLength(0);
    }
    // Opbouw: geen groef, wel doorvoer en strip.
    const opbouw = buildCabinetModel({ ...ACCEPT, led: { enabled: true, side: "links", inbouw: false } });
    expect(opbouw.panels.some((p) => p.ops.some((o) => o.layer === "LED_GROEF_7MM"))).toBe(false);
    expect(opbouw.panels.some((p) => p.ops.some((o) => o.layer === "BOOR_10MM"))).toBe(true);
    expect(opbouw.hardware.some((h) => h.name.includes("inbouwprofiel"))).toBe(false);
    expect(opbouw.cells.every((c) => c.led)).toBe(true);
  });

  it("dichtvak: inliggende deur met Ø35-cups, montageplaatboringen in de staander en een rugpaneel", () => {
    const model = buildCabinetModel({ ...ACCEPT, cellFills: { "0:1:1": "deur" } });
    const cell = model.cells.find((c) => c.key === "0:1:1")!;
    expect(cell.fill).toBe("deur");
    const doors = model.panels.filter((p) => p.type === "deur");
    expect(doors).toHaveLength(1);
    const d = doors[0];
    expect(d.place.w).toBeCloseTo(cell.w - 4, 1);
    expect(d.place.h).toBeCloseTo(cell.h - 4, 1);
    expect(d.place.z + d.place.d).toBeCloseTo(ACCEPT.depth, 1); // vlak met de voorkant
    expect(d.machineSide).toBe("B");
    const cups = d.ops.filter((o): o is CircleOp => o.kind === "circle" && o.layer === "BOOR_35MM");
    expect(cups).toHaveLength(2);
    for (const c of cups) {
      expect(c.diameter).toBe(35);
      expect(c.depth).toBe(13);
      expect(c.through).toBe(false);
      expect(c.cx).toBeGreaterThanOrEqual(0);
      expect(c.cx).toBeLessThanOrEqual(d.length);
      expect(c.cy).toBeGreaterThanOrEqual(0);
      expect(c.cy).toBeLessThanOrEqual(d.width);
    }
    // Kolom 1 van 4 → scharnier links → staander S2 (A-zijde): 2 scharnieren × 2 boringen.
    const s2 = model.panels.find((p) => p.id === "S2")!;
    const plate = s2.ops.filter(
      (o): o is CircleOp => o.kind === "circle" && o.layer === "BOOR_5MM" && o.diameter === 5,
    );
    expect(plate).toHaveLength(4);
    for (const h of plate) {
      expect(h.side).toBe("A");
      expect(h.cy).toBeCloseTo(ACCEPT.depth - 37, 1);
    }
    const s3 = model.panels.find((p) => p.id === "S3")!;
    expect(s3.ops.filter((o) => o.kind === "circle" && o.diameter === 5)).toHaveLength(0);
    // Dichtvak heeft ook een rugpaneel.
    const rugs = model.panels.filter((p) => p.type === "rug");
    const base = buildCabinetModel(ACCEPT).panels.filter((p) => p.type === "rug");
    expect(rugs.length).toBe(base.length + 1);
    expect(model.hardware.find((h) => h.name.startsWith("Potscharnier"))?.qty).toBe(2);
    expect(model.hardware.find((h) => h.name.startsWith("Push-to-open"))?.qty).toBe(1);
    // Nesting en DXF.
    const nesting = nestPanels(model.panels);
    expect(nesting.errors).toHaveLength(0);
    const all = nesting.sheets.map((s) => sheetToDxf(s)).join("\n");
    expect(all).toContain("BOOR_35MM_D13");
  });

  it("dichtvak rechts scharniert rechts; hoge deur krijgt 3 scharnieren; volledige rug blijft mogelijk", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      omittedShelves: { "0:3:2": true, "0:3:3": true },
      cellFills: { "0:3:1": "deur" },
      rugMode: "volledig",
    });
    const door = model.panels.find((p) => p.type === "deur")!;
    expect(door.place.h).toBeGreaterThan(900);
    expect(door.ops.filter((o) => o.layer === "BOOR_35MM")).toHaveLength(3);
    const s5 = model.panels.find((p) => p.id === "S5")!; // rechter buitenstaander, B-zijde
    const plate = s5.ops.filter((o): o is CircleOp => o.kind === "circle" && o.diameter === 5);
    expect(plate).toHaveLength(6);
    expect(plate.every((h) => h.side === "B" && !h.through)).toBe(true);
    expect(model.panels.filter((p) => p.type === "rug").length).toBeGreaterThan(0);
    expect(nestPanels(model.panels).errors).toHaveLength(0);
  });
});

describe("LED-bekabeling: doorlussen per rij, één bedrade zijde", () => {
  const LED: Partial<CabinetConfig> = { led: { enabled: true, side: "links", inbouw: true } };
  const holesOf = (model: ReturnType<typeof buildCabinetModel>, id: string) =>
    model.panels
      .find((p) => p.id === id)!
      .ops.filter((o): o is CircleOp => o.kind === "circle" && o.layer === "BOOR_10MM");

  it("lust elke rij door de binnenstaanders door en laat de buitenste dicht", () => {
    const model = buildCabinetModel({ ...ACCEPT, ...LED });
    // 4 kolommen × 5 rijen: elke binnenstaander krijgt één doorvoer per rij.
    expect(holesOf(model, "S1")).toHaveLength(0);
    expect(holesOf(model, "S5")).toHaveLength(0);
    const cellTops = model.cells
      .filter((c) => c.col === 1)
      .map((c) => c.y + c.h)
      .sort((a, b) => a - b);
    for (const id of ["S2", "S3", "S4"]) {
      const holes = holesOf(model, id);
      expect(holes, id).toHaveLength(ACCEPT.rows);
      expect(holes.every((h) => h.diameter === 10 && h.through)).toBe(true);
      // Elke doorvoer zit 40 mm onder de bovenkant van een vak, achterin.
      const hoogtes = holes.map((h) => h.cx).sort((a, b) => a - b);
      hoogtes.forEach((h, k) => expect(h).toBeCloseTo(cellTops[k] - 40, 1));
      expect(holes.every((h) => Math.abs(h.cy - 28) < 0.01)).toBe(true);
    }
    expect(buildCabinetModel(ACCEPT).panels.some((p) => p.ops.some((o) => o.layer === "BOOR_10MM"))).toBe(false);
  });

  it("bedraadt maar één kolom verticaal, aan de gekozen zijde", () => {
    for (const side of ["links", "rechts"] as const) {
      const model = buildCabinetModel({ ...ACCEPT, led: { enabled: true, side, inbouw: true } });
      const planken = model.panels.filter((p) => p.type === "plank");
      const xs = [...new Set(planken.map((p) => p.place.x))].sort((a, b) => a - b);
      const driverX = side === "links" ? xs[0] : xs[xs.length - 1];
      for (const p of planken) {
        const holes = p.ops.filter((o) => o.layer === "BOOR_10MM");
        const isDriver = Math.abs(p.place.x - driverX) < 0.01;
        const isTop = p.place.y + p.place.h >= ACCEPT.height - 0.01;
        expect(holes.length, `${side}: ${p.id}`).toBe(isDriver && !isTop ? 1 : 0);
      }
      // De verticale streng zit aan de buitenzijde van die kolom.
      const driverPlank = planken.find(
        (p) => Math.abs(p.place.x - driverX) < 0.01 && p.place.y > 0,
      )!;
      const hole = driverPlank.ops.find((o): o is CircleOp => o.kind === "circle" && o.layer === "BOOR_10MM")!;
      if (side === "links") expect(hole.cx).toBeLessThan(driverPlank.length / 2);
      else expect(hole.cx).toBeGreaterThan(driverPlank.length / 2);
    }
  });

  it("houdt de doorvoeren vrij van dado's, Cabineo's en de rugsponning", () => {
    for (const joinery of ["dado", "cabineo"] as const) {
      for (const rugMount of ["geschroefd", "sponning"] as const) {
        const model = buildCabinetModel({ ...ACCEPT, ...LED, joinery, rugMount });
        const s = model.panels.find((p) => p.id === "S3")!;
        for (const hole of holesOf(model, "S3")) {
          for (const op of s.ops) {
            if (op === hole) continue;
            if (op.kind === "circle") {
              const d = Math.hypot(op.cx - hole.cx, op.cy - hole.cy);
              expect(d, `${joinery}/${rugMount}: ${op.layer}`).toBeGreaterThan(5 + op.diameter / 2);
            }
            if (op.kind === "rect") {
              const dx = Math.max(op.x - hole.cx, hole.cx - (op.x + op.w), 0);
              const dy = Math.max(op.y - hole.cy, hole.cy - (op.y + op.h), 0);
              expect(Math.hypot(dx, dy), `${joinery}/${rugMount}: ${op.layer}`).toBeGreaterThan(5);
            }
          }
        }
      }
    }
  });

  it("volgt een afwijkende indeling: samengevoegde vakken krijgen hun eigen doorvoer", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      ...LED,
      omittedShelves: { "0:2:2": true, "0:2:3": true },
    });
    // Kolom 2 heeft nu 3 vakken i.p.v. 5; de staander ernaartoe (S3) volgt die.
    expect(model.cells.filter((c) => c.col === 2)).toHaveLength(3);
    expect(holesOf(model, "S3")).toHaveLength(3);
    // De staander verder van de driver (S4) volgt kolom 3, die nog 5 vakken heeft.
    expect(holesOf(model, "S4")).toHaveLength(ACCEPT.rows);
    // Elke doorvoer ligt binnen het vak waar hij bij hoort.
    for (const h of holesOf(model, "S3")) {
      const past = model.cells.some(
        (c) => c.col === 2 && h.cx > c.y + 20 && h.cx < c.y + c.h - 20,
      );
      expect(past, `doorvoer op ${h.cx}`).toBe(true);
    }
  });

  it("laat de bekabeling van een tweede module omlaag via de bovenste plank", () => {
    const model = buildCabinetModel({ ...ACCEPT, ...LED, height: 3000 });
    expect(model.moduleCount).toBe(2);
    const planken = model.panels.filter((p) => p.type === "plank");
    const driverX = Math.min(...planken.map((p) => p.place.x));
    for (const p of planken) {
      const heeft = p.ops.some((o) => o.layer === "BOOR_10MM");
      const isDriver = Math.abs(p.place.x - driverX) < 0.01;
      const isTopVanKast = p.place.y + p.place.h >= 3000 - 0.01;
      expect(heeft, `${p.id} (module ${p.module})`).toBe(isDriver && !isTopVanKast);
    }
    // De rijdoorvoeren zitten in beide modules.
    const s3 = model.panels.filter((p) => p.id.startsWith("S") && p.staanderKey === "col:2");
    expect(s3).toHaveLength(2);
    expect(s3.every((p) => p.ops.some((o) => o.layer === "BOOR_10MM"))).toBe(true);
  });

  it("levert een kabelroute voor de 3D: een lijn per rij plus één verticale streng", () => {
    const model = buildCabinetModel({ ...ACCEPT, ...LED, base: "plint" });
    // 20 vakken → 20 horizontale leads, plus één verticale streng.
    expect(model.ledRoutes).toHaveLength(model.cells.length + 1);
    const horizontaal = model.ledRoutes.filter((r) => r[0][1] === r[1][1]);
    expect(horizontaal).toHaveLength(model.cells.length);
    // De leads van één rij liggen op dezelfde hoogte en sluiten op elkaar aan.
    const rij = horizontaal
      .filter((r) => Math.abs(r[0][1] - horizontaal[0][0][1]) < 0.01)
      .map((r) => [Math.min(r[0][0], r[1][0]), Math.max(r[0][0], r[1][0])] as const)
      .sort((a, b) => a[0] - b[0]);
    expect(rij).toHaveLength(ACCEPT.columns);
    for (let i = 1; i < rij.length; i++) expect(rij[i][0]).toBeCloseTo(rij[i - 1][1], 1);
    // De verticale streng zakt tot onder de onderste plank (naar de plint).
    const verticaal = model.ledRoutes.find((r) => r[0][0] === r[1][0] && r[0][1] !== r[1][1])!;
    expect(Math.min(verticaal[0][1], verticaal[1][1])).toBeLessThan(80);
    expect(buildCabinetModel(ACCEPT).ledRoutes).toHaveLength(0);
  });
});

describe("plint: inkeping in de binnenstaanders", () => {
  /** Ligt (u, v) binnen de contour van het paneel? (even-odd raycast) */
  const inside = (contour: [number, number][], u: number, v: number) => {
    let hit = false;
    for (let i = 0, j = contour.length - 1; i < contour.length; j = i++) {
      const [ui, vi] = contour[i];
      const [uj, vj] = contour[j];
      if (vi > v !== vj > v && u < ((uj - ui) * (v - vi)) / (vj - vi) + ui) hit = !hit;
    }
    return hit;
  };

  it("spaart de plint uit in de binnenstaanders en laat de buitenste heel", () => {
    const model = buildCabinetModel({ ...ACCEPT, base: "plint" });
    const plint = model.panels.find((p) => p.type === "plint")!;
    const plintBack = plint.place.z;
    const plintFront = plint.place.z + plint.place.d;

    for (const id of ["S2", "S3", "S4"]) {
      const s = model.panels.find((p) => p.id === id)!;
      expect(s.contour, `${id} moet een inkeping hebben`).toBeDefined();
      // Waar de plint zit is geen staandermateriaal meer.
      const v = plintBack - s.place.z + plint.place.d / 2; // hart van de plint, lokaal
      expect(inside(s.contour!, 40, v), `${id} op plinthoogte`).toBe(false);
      // Boven de plint staat de staander weer vol.
      expect(inside(s.contour!, 200, v), `${id} boven de plint`).toBe(true);
      // Achter de plint blijft de voet staan.
      expect(inside(s.contour!, 40, 100), `${id} voet achter de plint`).toBe(true);
    }
    // Buitenstaanders houden hun volle diepte; de plint stopt ernaast.
    for (const id of ["S1", "S5"]) {
      expect(model.panels.find((p) => p.id === id)!.contour).toBeUndefined();
    }
    expect(plint.place.x).toBeGreaterThan(ACCEPT.thickness);
    expect(plint.place.x + plint.place.w).toBeLessThan(model.snappedWidth - ACCEPT.thickness);
    // De inkeping loopt tot de voorkant en tot de plinthoogte.
    const s3 = model.panels.find((p) => p.id === "S3")!;
    expect(Math.max(...s3.contour!.map(([u]) => u))).toBeCloseTo(ACCEPT.height, 1);
    expect(s3.contour!.some(([u, v]) => u === 80 && v === s3.width)).toBe(true);
    expect(plintFront).toBeCloseTo(ACCEPT.depth - 40, 1);
    // Schroeven voor de plint staan in de hardwarelijst.
    expect(model.hardware.some((h) => h.name.includes("plint"))).toBe(true);
  });

  it("volgt de terugligging en combineert met de muurplint-inkeping", () => {
    for (const setback of [0, 40, 120]) {
      const model = buildCabinetModel({
        ...ACCEPT,
        base: "plint",
        plinthSetback: setback,
        wallSkirting: { height: 120, depth: 20 },
      });
      const plint = model.panels.find((p) => p.type === "plint")!;
      const s3 = model.panels.find((p) => p.id === "S3")!;
      const c = s3.contour!;
      // Voor-onder uitgespaard tot precies het achtervlak van de plint.
      const notchV = Math.min(...c.filter(([u]) => u === 80).map(([, v]) => v));
      expect(notchV).toBeCloseTo(plint.place.z - s3.place.z, 1);
      // Achter-onder blijft de muurplint-inkeping bestaan.
      expect(c.some(([u, v]) => u === 0 && v === 20)).toBe(true);
      expect(Math.min(...c.map(([, v]) => v))).toBe(0);
    }
  });

  it("waarschuwt als er te weinig staandervoet overblijft", () => {
    const ondiep = buildCabinetModel({
      ...ACCEPT,
      depth: 200,
      base: "plint",
      plinthSetback: 120,
    });
    expect(ondiep.warnings.some((w) => w.includes("staanderdiepte"))).toBe(true);
    expect(buildCabinetModel({ ...ACCEPT, base: "plint" }).warnings.some((w) => w.includes("staanderdiepte"))).toBe(false);
  });

  it("zonder plint blijven de staanders onaangetast", () => {
    for (const base of ["geen", "pootjes"] as const) {
      const model = buildCabinetModel({ ...ACCEPT, base });
      expect(model.panels.filter((p) => p.type === "staander").every((p) => !p.contour)).toBe(true);
    }
  });
});


describe("tussenschotten", () => {
  const cellOf = (m: ReturnType<typeof buildCabinetModel>, key: string) => m.cells.find((c) => c.key === key)!;
  const schotten = (m: ReturnType<typeof buildCabinetModel>, cellKey: string) =>
    m.panels.filter((p) => p.type === "schot" && p.dividerKey?.startsWith(`div:${cellKey}:`)).sort((a, b) => a.place.x - b.place.x);

  it("verdeelt schotten gelijk over het vak en geeft ze de vakhoogte en -diepte", () => {
    const model = buildCabinetModel({ ...ACCEPT, joinery: "cabineo", dividers: { "0:1:1": 2 } });
    const cell = cellOf(model, "0:1:1");
    const ds = schotten(model, "0:1:1");
    expect(ds).toHaveLength(2);
    expect(ds.map((d) => d.dividerKey)).toEqual(["div:0:1:1:0", "div:0:1:1:1"]);
    const t = ACCEPT.thickness;
    const sub = [ds[0].place.x - cell.x, ds[1].place.x - (ds[0].place.x + t), cell.x + cell.w - (ds[1].place.x + t)];
    expect(Math.max(...sub) - Math.min(...sub)).toBeLessThan(0.3);
    for (const d of ds) {
      expect(d.place.h).toBeCloseTo(cell.h, 1);
      expect(d.length).toBeCloseTo(cell.h, 1);
      expect(d.width).toBeCloseTo(ACCEPT.depth, 1);
      expect(d.place.y).toBeCloseTo(cell.y, 1);
      expect(d.machineSide).toBe("A");
    }
    expect(model.panels.filter((p) => p.type === "schot")).toHaveLength(2);
  });

  it("dado-kast: dado in de plank erboven, schroeven van onderaf door de plank eronder, inkeping aan de voorhoek", () => {
    const model = buildCabinetModel({ ...ACCEPT, dividers: { "0:1:1": 1 } });
    const d = schotten(model, "0:1:1")[0];
    const cell = cellOf(model, "0:1:1");
    // Steekt 7 mm in de plank erboven; inkeping boven-voor.
    expect(d.length).toBeCloseTo(cell.h + 7, 1);
    expect(d.notches).toHaveLength(1);
    expect(d.notches[0].x).toBeCloseTo(d.length - 7, 1);
    expect(d.notches[0].y + d.notches[0].h).toBeCloseTo(d.width, 1);
    // Plank erboven: één dado op zijde B ter plekke van het schot.
    const boven = model.panels.find((p) => p.type === "plank" && Math.abs(p.place.y - (cell.y + cell.h)) < 0.01 && p.place.x < d.place.x && p.place.x + p.place.w > d.place.x)!;
    const dado = boven.ops.filter((o): o is RectOp => o.kind === "rect" && o.layer === "DADO_7MM");
    expect(dado).toHaveLength(1);
    expect(dado[0].side).toBe("B");
    expect(boven.place.x + dado[0].x).toBeCloseTo(d.place.x, 1);
    expect(dado[0].w).toBe(ACCEPT.thickness);
    expect(dado[0].h).toBeCloseTo(ACCEPT.depth - 30, 1);
    // Plank eronder: twee Ø4,5 doorlopend, in het hart van het schot.
    const onder = model.panels.find((p) => p.type === "plank" && Math.abs(p.place.y + p.place.h - cell.y) < 0.01 && p.place.x < d.place.x && p.place.x + p.place.w > d.place.x)!;
    const schroef = onder.ops.filter((o): o is CircleOp => o.kind === "circle" && o.layer === "BOOR_4_5MM");
    expect(schroef).toHaveLength(2);
    for (const h of schroef) {
      expect(h.through).toBe(true);
      expect(onder.place.x + h.cx).toBeCloseTo(d.place.x + ACCEPT.thickness / 2, 1);
    }
    expect(model.hardware.find((h) => h.name.includes("tussenschotten"))?.qty).toBe(2);
    expect(nestPanels(model.panels).errors).toHaveLength(0);
  });

  it("cabineo-kast: pockets in het schot, blinde boutgaten erboven en doorlopende eronder", () => {
    const model = buildCabinetModel({ ...ACCEPT, joinery: "cabineo", dividers: { "0:1:1": 1 } });
    const zonder = buildCabinetModel({ ...ACCEPT, joinery: "cabineo" });
    const d = schotten(model, "0:1:1")[0];
    const cell = cellOf(model, "0:1:1");
    const pockets = d.ops.filter((o) => o.layer === "CABINEO_11MM");
    expect(pockets).toHaveLength(4); // 2 uiteinden × 2
    expect(pockets.every((o) => o.side === "A")).toBe(true);
    const boven = model.panels.find((p) => p.type === "plank" && Math.abs(p.place.y - (cell.y + cell.h)) < 0.01 && p.place.x < d.place.x && p.place.x + p.place.w > d.place.x)!;
    const onder = model.panels.find((p) => p.type === "plank" && Math.abs(p.place.y + p.place.h - cell.y) < 0.01 && p.place.x < d.place.x && p.place.x + p.place.w > d.place.x)!;
    const inMidden = (p: typeof boven) => p.ops.filter((o): o is CircleOp => o.kind === "circle" && o.diameter === 5 && Math.abs(p.place.x + o.cx - (d.place.x + ACCEPT.thickness - 5)) < 0.1); // 5 mm uit het pocketvlak
    const bovenGaten = inMidden(boven);
    const onderGaten = inMidden(onder);
    expect(bovenGaten).toHaveLength(2);
    expect(bovenGaten.every((h) => !h.through && h.depth === ACCEPT.cabineoSize)).toBe(true);
    expect(onderGaten).toHaveLength(2);
    expect(onderGaten.every((h) => h.through)).toBe(true);
    const cab = (m: typeof model) => m.hardware.find((h) => h.name.startsWith("Lamello Cabineo"))!.qty;
    expect(cab(model) - cab(zonder)).toBe(4);
    expect(nestPanels(model.panels).errors).toHaveLength(0);
  });

  it("begrenst het aantal en de verschuiving op de minimale deelvakbreedte", () => {
    const veel = buildCabinetModel({ ...ACCEPT, dividers: { "0:1:1": 20 } });
    const cell = cellOf(veel, "0:1:1");
    const nMax = Math.floor((cell.w - 100) / (100 + ACCEPT.thickness));
    expect(schotten(veel, "0:1:1")).toHaveLength(nMax);
    expect(veel.warnings.some((w) => w.includes("tussenschot"))).toBe(true);

    const ver = buildCabinetModel({ ...ACCEPT, dividers: { "0:1:1": 1 }, dividerOffsets: { "0:1:1:0": -5000 } });
    const d = schotten(ver, "0:1:1")[0];
    expect(d.place.x - cellOf(ver, "0:1:1").x).toBeCloseTo(100, 1);

    const mid = buildCabinetModel({ ...ACCEPT, dividers: { "0:1:1": 1 }, dividerOffsets: { "0:1:1:0": 40 } });
    const d0 = schotten(buildCabinetModel({ ...ACCEPT, dividers: { "0:1:1": 1 } }), "0:1:1")[0];
    expect(schotten(mid, "0:1:1")[0].place.x - d0.place.x).toBeCloseTo(40, 1);
  });

  it("volgt verloop en profiel en krijgt een LED-doorvoer", () => {
    const model = buildCabinetModel({
      ...ACCEPT,
      dividers: { "0:2:2": 1 },
      backTaper: { left: 150, right: 0 },
      frontProfile: { type: "bol", amplitude: 60, periodes: 2, mirror: false },
      led: { enabled: true, side: "links", inbouw: true },
    });
    const d = schotten(model, "0:2:2")[0];
    const xc = d.place.x + ACCEPT.thickness / 2;
    const W = model.snappedWidth;
    const back = 150 * (1 - xc / W);
    expect(d.place.z).toBeCloseTo(back, 0);
    expect(d.place.d).toBeLessThan(ACCEPT.depth - back + 0.01);
    expect(d.ops.some((o) => o.kind === "circle" && o.layer === "BOOR_10MM" && o.through)).toBe(true);
  });

  it("verdwijnt met de config en telt in BOM en nesting", () => {
    // Twee kolommen: een vak van ~880 mm heeft ruimte voor 3 schotten.
    const met = buildCabinetModel({ ...ACCEPT, columns: 2, dividers: { "0:0:0": 3 } });
    expect(met.panels.filter((p) => p.type === "schot")).toHaveLength(3);
    expect(buildCabinetModel(ACCEPT).panels.filter((p) => p.type === "schot")).toHaveLength(0);
    const n = nestPanels(met.panels);
    expect(n.errors).toHaveLength(0);
    expect(n.sheets.flatMap((s) => s.placements).filter((pl) => pl.panel.type === "schot")).toHaveLength(3);
  });
});


describe("tussenschotten delen de rug op", () => {
  const rugsIn = (m: ReturnType<typeof buildCabinetModel>, cellKey: string) => {
    const cell = m.cells.find((c) => c.key === cellKey)!;
    return m.panels
      .filter((p) => p.type === "rug" && p.place.y < cell.y + 1 && p.place.y + p.place.h > cell.y + cell.h - 1 && p.place.x + p.place.w / 2 > cell.x && p.place.x + p.place.w / 2 < cell.x + cell.w)
      .sort((a, b) => a.place.x - b.place.x);
  };

  it("geschroefd: één rugpaneel per deelvak, elk overlapt het schot met een halve dikte", () => {
    const zonder = buildCabinetModel({ ...ACCEPT, cellFills: { "0:1:1": "rug" } });
    const met = buildCabinetModel({ ...ACCEPT, cellFills: { "0:1:1": "rug" }, dividers: { "0:1:1": 2 } });
    expect(rugsIn(zonder, "0:1:1")).toHaveLength(1);
    const rugs = rugsIn(met, "0:1:1");
    expect(rugs).toHaveLength(3);
    const ds = met.panels.filter((p) => p.type === "schot").sort((a, b) => a.place.x - b.place.x);
    const t = ACCEPT.thickness;
    // Linkerpaneel eindigt op het hart van schot 1, middenpaneel begint daar.
    expect(rugs[0].place.x + rugs[0].place.w).toBeCloseTo(ds[0].place.x + t / 2, 1);
    expect(rugs[1].place.x).toBeCloseTo(ds[0].place.x + t / 2, 1);
    expect(rugs[1].place.x + rugs[1].place.w).toBeCloseTo(ds[1].place.x + t / 2, 1);
    // Drie deelpanelen met elk een halve schotdikte overlap tellen samen
    // precies op tot het ongedeelde paneel (de schotdiktes vallen eruit,
    // de extra overlappen komen erbij).
    expect(rugs.reduce((s, r) => s + r.place.w, 0)).toBeCloseTo(rugsIn(zonder, "0:1:1")[0].place.w, 0);
    // Schroeven per paneel nemen toe.
    const schroef = (m: typeof met) => m.hardware.find((h) => h.name.includes("(rug)"))!.qty;
    expect(schroef(met) - schroef(zonder)).toBe(2 * 8);
    expect(nestPanels(met.panels).errors).toHaveLength(0);
  });

  it("sponning: het schot krijgt aan beide zijden een groef en de deelpanelen vallen erin", () => {
    const m = buildCabinetModel({ ...ACCEPT, rugMount: "sponning", cellFills: { "0:1:1": "rug" }, dividers: { "0:1:1": 1 } });
    const d = m.panels.find((p) => p.type === "schot")!;
    const groeven = d.ops.filter((o): o is RectOp => o.kind === "rect" && o.layer === "RUG_SPONNING");
    expect(groeven.map((g) => g.side).sort()).toEqual(["A", "B"]);
    for (const g of groeven) {
      expect(g.x).toBe(0);
      expect(g.w).toBeCloseTo(d.length, 1);
      expect(g.y + g.h / 2).toBeCloseTo(12, 1);
    }
    const rugs = rugsIn(m, "0:1:1");
    expect(rugs).toHaveLength(2);
    // Paneelranden liggen in de groef: groefdiepte min 1 mm speling aan elke kant van het schot.
    const inGroef = rugGrooveDepth(ACCEPT.thickness) - 1;
    expect(rugs[0].place.x + rugs[0].place.w).toBeCloseTo(d.place.x + inGroef, 1);
    expect(rugs[1].place.x).toBeCloseTo(d.place.x + ACCEPT.thickness - inGroef, 1);
    // Geen groef zonder rug in het vak.
    const open = buildCabinetModel({ ...ACCEPT, rugMount: "sponning", cellFills: { "0:1:1": "open" }, dividers: { "0:1:1": 1 } });
    expect(open.panels.find((p) => p.type === "schot")!.ops.some((o) => o.layer === "RUG_SPONNING")).toBe(false);
  });

  it("volgt het verloop per deelpaneel", () => {
    const m = buildCabinetModel({ ...ACCEPT, cellFills: { "0:1:1": "rug" }, dividers: { "0:1:1": 2 }, backTaper: { left: 200, right: 0 } });
    const rugs = rugsIn(m, "0:1:1");
    expect(rugs).toHaveLength(3);
    for (const r of rugs) expect(r.yaw).toBeDefined();
    // Panelen liggen op oplopende diepte van links naar rechts (achterkant loopt naar 0).
    expect(rugs[0].place.z).toBeGreaterThan(rugs[1].place.z);
    expect(rugs[1].place.z).toBeGreaterThan(rugs[2].place.z);
  });
});

describe("plinthoogte instelbaar", () => {
  it("plint, staander-inkeping en onderste plank volgen de ingestelde hoogte", () => {
    const base = { ...DEFAULT_CONFIG, base: "plint" as const, columns: 3 };
    const std = buildCabinetModel(base);
    const hoog = buildCabinetModel({ ...base, plinthHeight: 120 });
    const plint = hoog.panels.find((p) => p.type === "plint")!;
    expect(plint.width).toBe(120);
    expect(plint.place.h).toBe(120);
    expect(std.panels.find((p) => p.type === "plint")!.place.h).toBe(80);
    // Onderste plank ligt 40 mm hoger, totale hoogte gelijk.
    const lowest = (m: typeof std) => Math.min(...m.panels.filter((p) => p.type === "plank").map((p) => p.place.y));
    expect(lowest(hoog) - lowest(std)).toBeCloseTo(40, 3);
    expect(Math.max(...hoog.panels.map((p) => p.place.y + p.place.h))).toBeCloseTo(base.height, 3);
    // Binnenstaander: inkeping voor-onder reikt tot de plinthoogte.
    const inner = hoog.panels.find((p) => p.type === "staander" && p.staanderKey)!;
    expect(inner.contour!.some(([u]) => Math.abs(u - 120) < 0.6)).toBe(true);
  });

  it("wordt begrensd op 40–200 mm", () => {
    const laag = buildCabinetModel({ ...DEFAULT_CONFIG, base: "plint", plinthHeight: 10 });
    const hoog = buildCabinetModel({ ...DEFAULT_CONFIG, base: "plint", plinthHeight: 900 });
    expect(laag.panels.find((p) => p.type === "plint")!.place.h).toBe(40);
    expect(hoog.panels.find((p) => p.type === "plint")!.place.h).toBe(200);
  });
});

describe("rugdikte (HDF) instelbaar", () => {
  it("rugpanelen en sponning volgen de dikte", () => {
    const cfg = { ...DEFAULT_CONFIG, rugMount: "sponning" as const, cellFills: { "0:0:0": "rug" as const } };
    const m3 = buildCabinetModel({ ...cfg, hdfThickness: 3 });
    const m6 = buildCabinetModel({ ...cfg, hdfThickness: 6 });
    for (const [m, d] of [[m3, 3], [m6, 6]] as const) {
      const rug = m.panels.find((p) => p.type === "rug")!;
      expect(rug.thickness).toBe(d);
      expect(rug.place.d).toBe(d);
      const grooves = m.panels
        .flatMap((p) => p.ops)
        .filter((o): o is Extract<typeof o, { kind: "rect" }> => o.layer === "RUG_SPONNING" && o.kind === "rect");
      expect(grooves.length).toBeGreaterThan(0);
      for (const g of grooves) expect(Math.min(g.w, g.h)).toBeCloseTo(d, 3);
      expect(m.hardware.some((h) => h.name.includes(`HDF rugpaneel ${d} mm`))).toBe(true);
    }
  });

  it("wordt begrensd op 2,5–10 mm", () => {
    const cfg = { ...DEFAULT_CONFIG, cellFills: { "0:0:0": "rug" as const } };
    expect(buildCabinetModel({ ...cfg, hdfThickness: 1 }).panels.find((p) => p.type === "rug")!.thickness).toBe(2.5);
    expect(buildCabinetModel({ ...cfg, hdfThickness: 40 }).panels.find((p) => p.type === "rug")!.thickness).toBe(10);
  });
});

describe("verbindingen volgens het Lamello-maatblad en dubbele sponningen", () => {
  /** Voorraadkast kantine (links): 596 diep, multiplex 21, Cabineo 12, rug per vak in sponningen. */
  const fills: Record<string, "rug"> = {};
  for (let c = 0; c < 3; c++) for (let r = 0; r < 5; r++) fills[`0:${c}:${r}`] = "rug";
  const KAST: CabinetConfig = {
    ...DEFAULT_CONFIG,
    depth: 596,
    width: 1274,
    columns: 3,
    joinery: "cabineo",
    cabineoSize: 12,
    materialId: "multiplex",
    nominalThickness: 21,
    thickness: 21,
    rugMode: "per-vak",
    rugMount: "sponning",
    cellFills: fills,
    plinthSetback: 0,
  };
  const m = buildCabinetModel(KAST);
  const t = KAST.thickness;

  it("geeft geen waarschuwingen", () => {
    expect(m.warnings).toEqual([]);
  });

  it("boutgat 5 mm boven de onderzijde van de plank (pocketvlak), niet in het hart", () => {
    const plankYs = m.panels.filter((p) => p.type === "plank").map((p) => p.place.y);
    for (const s of m.panels.filter((p) => p.type === "staander")) {
      const holes = s.ops.filter((o): o is CircleOp => o.kind === "circle" && o.layer === "BOOR_5MM");
      expect(holes.length).toBeGreaterThan(0);
      for (const h of holes) {
        const y = s.place.y + h.cx;
        expect(plankYs.some((py) => Math.abs(y - (py + 5)) < 0.06), `${s.id} gat op ${y}`).toBe(true);
      }
    }
  });

  it("hooguit 300 mm tussen twee Cabineo's; links en rechts van een binnenstaander nooit op dezelfde plek", () => {
    expect(cabineoPositions(596, "a")).toEqual([60, 298, 536]);
    expect(cabineoPositions(596, "b")).toEqual([100, 338, 496]);
    for (const side of ["a", "b"] as const) {
      const pos = cabineoPositions(596, side);
      for (let k = 1; k < pos.length; k++) expect(pos[k] - pos[k - 1]).toBeLessThanOrEqual(300);
    }
    const inner = m.panels.find((p) => p.id === "S2")!;
    const holes = inner.ops.filter((o): o is CircleOp => o.kind === "circle");
    const opNiveau = new Map<number, number[]>();
    for (const h of holes) opNiveau.set(h.cx, [...(opNiveau.get(h.cx) ?? []), h.cy]);
    for (const [, cys] of opNiveau) {
      expect(cys).toHaveLength(6); // 3 per zijde
      const sorted = [...cys].sort((a, b) => a - b);
      for (let k = 1; k < sorted.length; k++) expect(sorted[k] - sorted[k - 1]).toBeGreaterThanOrEqual(20);
    }
    // Pockets in de planken: 3 per uiteinde.
    const plank = m.panels.find((p) => p.type === "plank")!;
    expect(plank.ops.filter((o) => o.layer === "CABINEO_11MM")).toHaveLength(6);
    // 3 kolommen × 6 planken × 2 uiteinden × 3.
    expect(m.hardware.find((h) => h.name === "Lamello Cabineo 12")!.qty).toBe(108);
  });

  it("sponningen aan beide zijden laten minstens een derde van de plaat staan", () => {
    expect(rugGrooveDepth(21)).toBe(7);
    expect(rugGrooveDepth(18)).toBe(6);
    expect(rugGrooveDepth(30)).toBe(10);
    let tweezijdig = 0;
    for (const p of m.panels.filter((x) => x.type !== "rug")) {
      const g = p.ops.filter((o): o is RectOp => o.kind === "rect" && o.layer === "RUG_SPONNING");
      for (const a of g.filter((o) => o.side === "A")) {
        for (const b of g.filter((o) => o.side === "B")) {
          const overlap = a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
          if (!overlap) continue;
          tweezijdig++;
          expect(t - a.depth - b.depth, p.id).toBeGreaterThanOrEqual(t / 3);
        }
      }
    }
    expect(tweezijdig).toBeGreaterThan(0); // tussenplanken en binnenstaanders
    // Het rugpaneel valt groefdiepte min 1 mm speling in elke groef.
    const rug = m.panels.find((p) => p.type === "rug")!;
    const cell = m.cells[0];
    expect(rug.place.w).toBeCloseTo(cell.w + 2 * (rugGrooveDepth(t) - 1), 1);
    expect(rug.place.h).toBeCloseTo(cell.h + 2 * (rugGrooveDepth(t) - 1), 1);
  });

  it("de DXF noemt de groefdiepte in de laag", () => {
    const all = nestPanels(m.panels).sheets.map((s) => sheetToDxf(s)).join("\n");
    expect(all).toContain("RUG_SPONNING_D7");
    expect(all).not.toMatch(/^RUG_SPONNING(_B)?\r?$/m);
    expect(all).toContain("BOOR_5MM_D12");
  });

  it("schot: boutgaten 5 mm uit het pocketvlak (zijde A)", () => {
    const ms = buildCabinetModel({ ...KAST, dividers: { "0:1:1": 1 } });
    const d = ms.panels.find((p) => p.type === "schot")!;
    const xs = ms.panels
      .filter((p) => p.type === "plank")
      .flatMap((p) => p.ops.filter((o): o is CircleOp => o.kind === "circle" && o.layer === "BOOR_5MM").map((o) => p.place.x + o.cx));
    expect(xs.length).toBe(2 * 3);
    for (const x of xs) expect(x).toBeCloseTo(d.place.x + t - 5, 1);
  });
});
