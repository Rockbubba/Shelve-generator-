# Boekenkast-configurator met CNC-output

Webapp (Tylko/Regalraum-stijl) waarmee je een boekenkast parametrisch
configureert. Output: plaat-geoptimaliseerde DXF-bestanden per plaat en een
onderdelenlijst (CSV + printbare PDF) voor een flatbed CNC met platen van
**2440 × 1220 × 18 mm**.

## Stack

- Next.js 14 (App Router) + TypeScript + Tailwind
- three.js (vanilla) voor de 3D-preview (PBR-materialen, omgevingslicht, aanzichtenkubus)
- Nesting en DXF-generatie volledig client-side — geen backend

## Ontwikkelen

```bash
npm install
npm run dev        # http://localhost:3000
npm test           # vitest: model-, nesting- en DXF-tests
npm run build      # productie-build
```

## Hoe het werkt

### Dienst op heimdall

De lokale productie-installatie draait als Docker-container `shelve-generator`
met automatische herstart (`unless-stopped`) en een HTTP-healthcheck.

- LAN: http://192.168.1.82:3013
- Tailscale: https://heimdall.tail5b31d1.ts.net:8450
- Portal: **Diensten → Portaal en eigen apps → Shelve generator**.

Starten of bijwerken vanuit deze checkout:

```bash
docker compose up -d --build --wait
docker compose logs --tail=50
```

De Tailscale-proxy is persistent ingesteld met
`sudo tailscale serve --bg --https=8450 http://127.0.0.1:3013`.
De portalregistratie is herhaalbaar met:

```bash
docker exec -i netlog-postgres psql -U netlog -d netlog -v ON_ERROR_STOP=1 < register-portal.sql
```

Ontwerpen en instellingen worden door de bestaande app in de browser bewaard;
de container heeft geen eigen database of persistent volume nodig.

### Ontwerp náár de plaat (strip-nesting)

De plaat wordt eerst opgedeeld in stroken op kastdiepte. Freesbaan 8 mm,
plaatrand 10 mm rondom vrij. De diepte-opties in de UI zijn precies de
waardes waarbij `n` stroken plus freesbanen de 1220 mm exact vullen:

| Stroken | Diepte |
| ------- | ------ |
| 2       | 596 mm |
| 3       | 394,6 mm |
| 4       | 294 mm |

De gevraagde kastbreedte wordt stilletjes (± max 12 mm) aangepast zodat
`m` planken plus freesbanen een strook van 2420 mm exact vullen; ver van
zo'n grens blijft de gevraagde maat staan en toont de UI de restlengte.

De nesting zelf (`lib/nesting.ts`) is strookgebaseerd maar met variabele
strookhoogtes: onderdelen worden op breedte (aflopend) en lengte gesorteerd,
elke strook krijgt de hoogte van het breedste onderdeel erin, smallere
onderdelen (plint, rugpanelen van gewone vakken naast een samengevoegd vak)
worden binnen een strook op elkaar gestapeld en gaan anders naar een lage
strook in de restbreedte van een plaat. Plaatsing is best-fit: een onderdeel
gaat naar de strook waar het het krapst past, zodat lange rests bewaard
blijven. Onderdelen mogen 90° gedraaid worden als dat beter past: HDF-
rugpanelen altijd, 18mm-onderdelen alleen bij nerfloze materialen (MDF,
spaanplaat, HPL; multiplex niet). Contour en bewerkingen draaien in DXF en
preview mee (gedraaide onderdelen zijn met ↻ gemarkeerd). De preview tekent
de stroken gestippeld mee. HDF-rugpanelen nesten apart op een eigen
4mm-plaat.

**Plaatvoorraad.** Onder *Materiaal* staat per materiaal (18 mm en HDF) een
voorraadlijst: plaatmaat plus aantal. Aantal leeg = onbeperkt (de
standaardplaat die je bijbestelt); regels met een aantal — restplaten van
eerdere producties, al ingekochte platen, of een grotere plaatmaat — gebruikt
de nesting eerst, in lijstvolgorde. Elke plaat heeft daarbij zijn eigen maat:
een onderdeel dat niet op een restplaat past gaat door naar de volgende maat.
Is de voorraad op en is er geen onbeperkte maat, dan komen de resterende
onderdelen op "extra" platen van 2440 × 1220 met een melding hoeveel er
bijbesteld moeten worden. Yield en platenteller rekenen met het werkelijke
bruto-oppervlak van de gebruikte platen. De diepte-opties en de
breedtesnapping blijven op de standaardplaat (2440 × 1220) gebaseerd.

### Constructie

- Doorlopende staanders (H × D), planken ertussen.
- **Blinde dado** (default): groef in de staander, 7 mm diep, breedte =
  gemeten plaatdikte, stopt 30 mm vóór de voorzijde. De plankhoeken krijgen
  een inkeping van 7 × 34 mm (dadodiepte × stopafstand + freesradius) zodat
  de voorzijde vlak sluit. Per naad een Ø8-boring in de dadobodem plus een
  blinde Ø8-boring in het plankvlak (onderzijde) als montageborging met
  deuvel 8 × 35 en lijm.
- **Cabineo** (demontabel): pockets in het plankvlak (onderzijde), voor en
  achter op 60 mm (zijde A) of 100 mm (zijde B) uit de rand, en ertussen
  gelijk verdeeld zoveel extra dat er nooit meer dan 300 mm tussen twee
  Cabineo's zit (Lamello-maatblad, montage stap 1). Bij 596 mm diep zijn dat
  er 3 per naad (60/298/536 en 100/338/496: aan zijde B ook in het midden
  40 mm verschoven, zodat de doorlopende boutgaten nooit samenvallen).
  Pocket exact volgens het officiële Lamello-maatblad: drie
  Ø15-cirkels haaks op de naad, harten op 3,6 / 14,8 / 26 mm vanaf het
  plankeinde, 11 mm diep. Drie plaatsingsvarianten, kiesbaar in de UI:
  *boor Ø15* (3 boringen, laag `BOOR_15MM_D11`), *frees Ø10 of kleiner*
  (exacte verenigingscontour) en *frees Ø12* (contour met rechte brugjes
  op y = ±6), beide op laag `CABINEO_11MM`. In de staander: Ø5-boutgaten
  met het hart **5 mm boven de onderzijde van de plank** (het pocketvlak;
  maatblad "Bund aufliegend": D − 5 mm vanaf het andere vlak), dus niet in
  het hart van de plankdikte (binnenstaanders doorlopend; buitenstaanders
  blind 8 mm bij Cabineo 8, 12 mm bij Cabineo 12; bij HPL Ø5,5 boren).
  Bij een tussenschot zit het boutgat 5 mm uit het pocketvlak van het schot.
- Een kast kan uit één stuk zo hoog zijn als de bruikbare plaatlengte
  (2440 min 2 x 10 mm rand = 2420 mm): de staanders zijn dan precies een
  plaat lang. Hogere kasten worden automatisch opgedeeld in gestapelde
  modules met elk hun eigen staanders.

### Schrankstabiliteit

- Rugpanelen: HDF (dikte instelbaar, standaard 4 mm) per vak, geschroefd of in een gefreesde groef
  (`RUG_SPONNING_D…`: rugdikte breed, hart 12 mm uit de achterkant, 10 mm
  diep maar nooit dieper dan een derde van de plaatdikte: 18 mm → 6 diep,
  21 mm → 7 diep). Tussenplanken, binnenstaanders en schotten krijgen de
  groef aan beide zijden op dezelfde plek; zo blijft er minstens een derde
  van de plaat tussen de twee groeven staan. Het paneel valt groefdiepte
  min 1 mm in elke groef.
  De generator stelt automatisch hoekvakken + de onderste rij voor;
  per vak te togglen door in de 3D-preview op het vak te tikken.
- Muurbevestiging: 2 L-beugels in de hardware-lijst, verplicht getoond
  boven 1500 mm hoogte.
- Kast zonder enige rug én zonder muurbevestiging geeft een waarschuwing.

### DXF-output

Eén DXF (R12 / AC1009, mm) per plaat — het meest universeel leesbare
DXF-formaat (VCarve, Fusion, Illustrator) — lagen gescheiden per bewerking:

| Laag | Bewerking |
| ---- | --------- |
| `CONTOUR` | doorfrezen (gesloten polylines) |
| `DADO_7MM` | pocket 7 mm diep |
| `BOOR_8MM_D15` | deuvelboring Ø8, 15 mm diep (dadobodem staander) |
| `BOOR_8MM_D10` | deuvelboring Ø8, 10 mm diep (plankvlak, blind) |
| `BOOR_5MM_DOOR` | Cabineo-boutgaten Ø5, doorlopend (binnenstaanders) |
| `BOOR_5MM_D8` | Cabineo-boutgaten Ø5, blind 8 mm (buitenstaanders) |
| `BOOR_15MM_D11` | Cabineo plaatsing via boren: 3 × Ø15, 11 mm diep |
| `CABINEO_11MM` | Cabineo-pocketcontour (3 × Ø15-klaverblad), 11 mm diep |
| `RUG_SPONNING_D7` | groef op rugdikte (standaard 4 mm) breed; diepte in de naam (t/3, max. 10) |
| `GRAVURE` | onderdeel-ID's, 0,5 mm diep |
| `PLAATRAND` | referentie, niet frezen |

DXF is 2D: de freesdiepte reist mee via de laagconventie. Boringen krijgen
daarom een expliciet diepte-suffix (`_D15` = 15 mm vanaf het vlak,
`_DOOR` = doorlopend), zodat je in CAM per laag één diepte instelt.

### Werktekening

Stap 4 exporteert naast de DXF's en de onderdelenlijst een werktekening van
de complete kast (`lib/drawing.ts`): vooraanzicht, linker zijaanzicht en
bovenaanzicht volgens de Europese projectiemethode (ISO 128: zijaanzicht
rechts van het vooraanzicht, bovenaanzicht eronder), op A3 liggend met kader
en titelblok. De schaal wordt automatisch gekozen uit de standaardreeks
(1:5 … 1:50) zodat alles op één blad past.

Bemating: totale breedte/hoogte/diepte, kolomopeningen, vakhoogtes van de
eerste kolom, plinthoogte en -terugligging (of poothoogte), diepte links en
rechts plus het verloop bij een schuine muur, en in elk vak de binnenmaat
(b × h). Tussenschotten, deuren, plint en poten staan in het vooraanzicht;
planken, rug en plint als verborgen (gestreepte) lijnen in het zijaanzicht;
de bovenplank volgt het voorkantprofiel in het bovenaanzicht.

Uitvoer: **Print / PDF** (nieuw venster op A3, printdialoog van de browser →
"opslaan als PDF"), **SVG** (vector, met de 3D-weergave uit de viewer in het
titelblok-vak) of **DXF** (lagen `KADER`, `CONTOUR`, `VERBORGEN` gestreept,
`MAAT`, `TEKST`; papiercoördinaten in mm).

### Éénzijdig frezen

Het ontwerp minimaliseert omklappen op het bed:

- **Planken liggen ondersteboven** in de DXF: deuvelgaten, Cabineo-pockets
  en gravure zitten allemaal op de onderzijde en worden in één opspanning
  gefreesd.
- **Cabineo-boutgaten**: in binnenstaanders doorlopend vanaf één zijde
  (de uitgang wordt afgedekt door de plank aan de andere kant); in
  buitenstaanders blind (Ø5 × 8 mm bij Cabineo 8, 12 mm bij Cabineo 12) vanaf de binnenzijde, zodat de
  buitenwang gaaf blijft. De randafstanden verschillen per staanderzijde
  (60 vs 100 mm, tussenliggende 40 mm verschoven) zodat bouten van linker-
  en rechtervak elkaar niet raken. Een Cabineo-kast is daarmee **volledig
  éénzijdig** (zonder rug in sponning).
- **Rug geschroefd** (default): het HDF-paneel overlapt de achterranden en
  wordt geschroefd — geen groeven. De optie *sponning* freest wél groeven
  en vergt dan bewerkingen aan twee zijden.
- **Blinde dado**: binnenstaanders hebben onvermijdelijk dado's aan beide
  zijden — dit zijn de enige onderdelen die omgeklapt worden. Die
  bewerkingen staan gespiegeld op lagen met suffix `_B`: omklappen over de
  **lange zijde** (staanders) resp. de **korte zijde** (planken, alleen bij
  rug-in-sponning).

De nesting-preview in de UI tekent alle bewerkingen mee (gestippeld =
tweede zijde), zodat je vóór het downloaden kunt controleren of dado's en
boringen op de juiste plek zitten.

### Materiaal, Cabineo-maat en kosten

- **Materiaal**: MDF, multiplex berken, spaanplaat (melamine) en HPL/compact,
  elk met eigen leverbare diktes (`SHEET_MATERIALS` in `lib/config.ts`).
  De gemeten plaatdikte blijft apart instelbaar (±1,5 mm rond de nominale
  dikte) en stuurt de dado-breedte. HPL schakelt automatisch naar
  Ø5,5-boutgaten voor Cabineo (laag `BOOR_5_5MM_…`), conform Lamello.
- **Cabineo 8 of 12**: zelfde pocket, andere schroefdiepte (8 resp. 12 mm)
  en minimale plaatdikte (16 resp. 19 mm); de validatie waarschuwt bij een
  te dunne plaat. Kleinere Cabineo-maten bestaan niet.
- **Machinetijd & kosten** (`lib/costing.ts`): contourlengtes × passes,
  uitruimlengte van pockets/groeven (oppervlak / effectieve baanbreedte),
  boringen en insteltijd per plaat → minuten en bewerkingskosten; plus
  materiaalkosten zodra een plaatprijs bekend is. De klant ziet alleen
  tijd en prijzen.
- **Admin-menu** op `/admin` (niet gelinkt vanuit de klant-UI): machine-
  parameters (voeding, snededieptes, frees, boortijden, insteltijd,
  uurtarief), plaatprijzen per materiaal × dikte en een schakelaar om het
  kostenblok te tonen. Opslag in localStorage van het apparaat — geen
  echte beveiliging; voor een publieke omgeving hoort hier een login voor.

### Speelse indeling en voorkantprofiel

- **Planken weglaten**: selecteer een tussenplank (in 3D of in de editor)
  en kies "Plank weglaten"; de vakken erboven en eronder versmelten tot één
  hoog vak (dado's, boringen, rugpanelen en raycast-vakken volgen). De
  weggelaten plank blijft als doorzichtige ghost zichtbaar — aantikken zet
  hem terug. Boven- en
  onderplank zijn structureel en blijven altijd. Boven 1000 mm vakhoogte
  waarschuwt de validatie voor ontbrekend dwarsverband.
- **Vakhoogtes per kolom**: in stap 2 staat een compact vooraanzicht van de
  indeling. Tik op een tussenplank (daar of in 3D) om hem te selecteren en
  sleep hem omhoog/omlaag (snapt op 10 mm) of gebruik de stepper; de
  vakken in die kolom veranderen mee, buurkolommen niet. Het model begrenst
  op 120 mm vakhoogte. Dado's/boringen in de staanders volgen per zijde.
  "Plank weglaten" en "Terug op grid" staan bij de geselecteerde plank.
- **Voorkantprofiel** (recht / golf / bol / hol / schuin): de voorkant wijkt
  over de breedte terug volgens `frontOffset(x)`. Staanders krijgen de
  diepte op hun eigen positie (rechthoekig, dado stopt 30 mm vóór hun eigen
  voorrand), planken een gebogen voorrand als echte contour waarvan de
  uiteinden exact op de staanderdiepte liggen (vlakke naad). De
  amplitude is begrensd zodat de kast nergens ondieper dan 120 mm wordt;
  onderdelen blijven binnen de strookhoogte, dus de nesting verandert niet.
  De DXF-contour van ondersteboven liggende planken wordt over de korte
  zijde gespiegeld.

### Kolombreedtes en volledige achterwand

- **Kolombreedtes**: in de indelingseditor (stap 2) zijn binnenstaanders
  selecteerbaar en horizontaal te slepen (snapt op 10 mm), of via de
  stepper "Positie staander". Buurkolommen krijgen dan verschillende
  planklengtes; buitenstaanders en totale breedte blijven vast. Het model
  begrenst op 150 mm vakbreedte. Voorkantprofiel en verloop achter worden
  op de werkelijke staanderposities geëvalueerd.
- **Volledig dichte achterwand**: optie "Rug → Volledig dicht". De hele
  achterzijde wordt met HDF gesloten, per module opgedeeld in stukken
  die op de HDF-plaat passen (≤ 1200 mm breed) met de naden achter
  staanderharten; boven een muurplint begint de wand pas boven de plint.
  Altijd geschroefd; alle vakken tellen als rug voor de stabiliteit. Tegen
  een scheve muur staat de wand onder de bijbehorende hoek.
- **Rugkleur** is apart instelbaar.

### Muur, pootjes en kleur

- **Scheve muur (verloop achter)**: geef links en rechts op hoeveel mm de
  achterkant wordt ingekort; het verloop ertussen is lineair. Staanders
  krijgen hun eigen achterkant (en dus diepte), planken een schuine
  achterrand als contour. Alle dieptematen worden intern in één globaal
  assenstelsel (muurlijn = 0) gerekend en per onderdeel naar het eigen
  CNC-frame vertaald, zodat dado's en boringen aan beide kanten van een naad
  exact samenvallen. Rugpanelen staan in hetzelfde schuine vlak: ze krijgen
  de bijbehorende `yaw` mee en zijn met factor `1/cos` verlengd, zodat ze hun
  opening ondanks de kanteling nog volledig afdekken — dat geldt zowel voor
  de losse panelen per vak als voor de stukken van een volledig dichte
  achterwand. De inkorting wordt begrensd zodat de kast nergens ondieper
  wordt dan 120 mm, ook niet samen met een voorkantprofiel dat op dezelfde
  plek diepte wegneemt; wordt er begrensd, dan meldt de generator dat.
- **Opslaan en herstellen** (`lib/storage.ts`, `components/SaveMenu.tsx`):
  elke wijziging wordt automatisch in de browser bewaard (localStorage,
  inclusief de actieve stap) en na een refresh hersteld. Via het
  bewaar-icoon rechtsboven in de 3D-viewer opent een dialoog waarin de klant
  benoemde ontwerpen bewaart, laadt of verwijdert, en
  kopieert een deellink (`?o=…`, alleen de afwijkingen van de standaard als
  base64url) om het ontwerp op een ander apparaat te openen of naar ons te
  sturen. "Opnieuw beginnen" zet alles terug naar de standaardkast. Oudere
  opgeslagen configuraties worden bij het laden aangevuld met nieuwe velden.
- **Concepten op Heimdall** (`concepten/concepten.json`, `app/api/concepten`):
  ontwerpen die op de server staan en op elk apparaat te laden zijn, onder
  *Opslaan / laden → Concepten op Heimdall*. Elk concept heeft `naam`,
  `datum`, `toelichting` en `config` (alleen de afwijkingen van de standaard
  volstaan; ontbrekende velden worden aangevuld). De map is in de container
  gekoppeld (`compose.yaml`), dus een nieuw concept in het bestand op Heimdall
  is direct zichtbaar zonder rebuild. Alleen lezen vanuit de UI.
- **Dichtvak** (`cellFills` = `deur`): tik een vak in 3D van open → rug →
  dichtvak. Een dichtvak krijgt een inliggende deur (2 mm lucht rondom,
  voorkant vlak met het ondiepste punt van het vak) plús een rugpaneel. De
  deur wordt van de binnenzijde bewerkt: Ø35-scharniercups 13 mm diep op
  22,5 mm van de scharnierkant (laag `BOOR_35MM_D13`), 2 scharnieren tot
  900 mm deurhoogte, 3 tot 1600, anders 4. De staander aan de scharnierkant
  krijgt per scharnier twee Ø5-boringen (32 mm uit elkaar, systeem 32) op
  37 mm van de deurvoorkant; blind bij buitenstaanders en dado-staanders,
  anders doorlopend vanaf zijde A (zoals de Cabineo-boutgaten). Scharnieren
  zitten aan de buitenkant van de kast (linkerhelft links, rechterhelft
  rechts), push-to-open zonder greep. Deuren breder dan 600 mm geven een
  waarschuwing.
- **LED-verlichting** (`led`): een 24 V-strip achter-boven in elk vak, aan
  de onderzijde van de plank erboven. *Inbouw* freest een groef 17 × 7 mm
  (laag `LED_GROEF_7MM`, hart op 28 mm van de achterrand, 40 mm vrij van de
  plankuiteinden zodat Cabineo-pockets en deuvels vrij blijven); *opbouw*
  laat de groef weg. De bekabeling volgt de lichtlijn: elke rij wordt
  *horizontaal* doorgelust met een Ø10-doorvoer (`BOOR_10MM_DOOR`) door elke
  binnenstaander, 40 mm onder de bovenkant van het vak en 28 mm uit de
  achterrand, zodat de strips als één lijn over de hele kastbreedte lopen.
  Alleen de kolom aan de gekozen zijde (links/rechts) is *verticaal* bedraad:
  daar zit in elke plank behalve de allerbovenste een doorvoer, 45 mm uit het
  staandervlak, die naar de driver in de plint zakt. Bij een kast van meer dan
  één module krijgt de bovenste plank van een onderliggende module ook een
  doorvoer. Wijkt de indeling van twee naastliggende kolommen zo sterk af dat
  er minder dan 60 mm hoogteoverlap is, dan wordt die kolom in plaats daarvan
  verticaal gevoed. De route zit als polylijn in `model.ledRoutes` en wordt in
  de 3D-weergave als doorzichtige overlay getekend (altijd zichtbaar, ook
  achter planken en staanders, want het is een schema); de BOM telt striplengte, profiel, driver(s) en de
  werkelijke kabellengte uit die route.
- **Betonplex** als materiaal (12/15/18/21 mm), filmbekleed dus nerfloos:
  onderdelen mogen gedraaid genest worden.
- **Tussenschotten** (`dividers`, `dividerOffsets`): verticale schotten
  binnen één vak, per vak een aantal (tik in de indelingseditor in een leeg
  vak) en per schot verschuifbaar (slepen, of via de positie-stepper; ook in
  3D aantikbaar). Ze worden gelijk verdeeld en begrensd zodat elk deelvak
  minimaal 100 mm breed blijft. Een schot heeft de hoogte van het vak en de
  diepte van de kast op die plek (verloop en profiel volgen mee) en wordt
  éénzijdig gefreesd: bij Cabineo pockets in het schot met blinde
  boutgaten in de onderzijde van de plank erboven en doorlopende boutgaten
  in de plank eronder; bij blinde dado een dado (7 mm, stopt 30 mm vóór de
  voorzijde) in de onderzijde van de plank erboven — het schot steekt daar
  7 mm in en krijgt de bijbehorende inkeping aan de voorhoek — en twee
  schroeven 4 × 40 van onderaf door de plank eronder (`BOOR_4_5MM_DOOR`).
  Bij LED-verlichting krijgt elk schot een Ø10-doorvoer zodat de strip van
  het vak in delen kan worden doorgelust. Een rugpaneel wordt door de
  schotten opgedeeld: één paneel per deelvak. Geschroefd overlappen de
  buurpanelen elk de halve schotdikte (zoals achter een binnenstaander); in
  sponning krijgt het schot aan beide zijden een groef en vallen de
  deelpanelen daarin. Onderdeelnummers `T1…`, in de BOM als "Tussenschot".
- **Plint**: 80 mm hoog tussen de buitenste staanders; standaard 40 mm
  teruggelegd t.o.v. het ondiepste punt van de voorkant, maar ook vlak met
  de voorkant of op een eigen maat (0–150 mm) te zetten; de plinthoogte is
  instelbaar (40–200 mm, standaard 80) en de romp erboven wordt navenant
  korter. De plint loopt in
  één stuk door, dus elke binnenstaander krijgt voor-onder een inkeping tot
  het achtervlak van de plint (onderdeel van de buitencontour, dus geen
  aparte bewerking). De buitenste staanders houden hun volle diepte en de
  plint stopt ernaast. Bij een grote terugligging in een ondiepe kast
  waarschuwt de generator als er te weinig staandervoet overblijft.
- **Bestaande muurplint**: hoogte en diepte opgeven; staanders krijgen
  achter-onder een inkeping en planken onder de plinthoogte worden met de
  plintdiepte ingekort (dado's beginnen daar later). De kast valt zo strak
  tegen de muur.
- **Pootjes**: type (rond / vierkant / conisch), hoogte, dikte en kleur;
  2 per staander, gerenderd in 3D en geteld in de hardware-lijst. De romp
  wordt met de poothoogte verkort zodat de totale hoogte gelijk blijft.
- **Profiel spiegelen**: elk voorkantprofiel (incl. schuin) is links↔rechts
  om te draaien.
- **Kleur**: acht presets plus vrije kleurkiezer; de rug wordt iets donkerder
  getint, pootjes hebben een eigen kleur.

### Datamodel v2-klaar

Elk vak heeft een `fill`-property (`open | rug | deur | lade | diagonaal`),
zodat deurtjes, lades en diagonale schotten later zonder refactor per vak
configureerbaar zijn.

## Projectstructuur

```
lib/config.ts     — constanten, types, diepte-opties
lib/model.ts      — parametrisch kastmodel → panelen + bewerkingen + hardware
lib/nesting.ts    — strip-nesting, yield
lib/storage.ts    — concept/ontwerpen in localStorage, deellink
lib/dxf.ts        — DXF-writer (lagen, polylines, cirkels, tekst)
lib/bom.ts        — onderdelenlijst + CSV
lib/drawing.ts    — werktekening (voor/zij/boven, bemating) → SVG / DXF
lib/export.ts     — downloads (DXF, zip, CSV, werktekening) met share sheet op mobiel
lib/render/       — three.js scene (PBR-materialen, omgevingslicht, edges,
                    aanzichtenkubus, snapshot voor de werktekening)
components/       — configurator-UI (mobile first: 3D + bottom sheet;
                    desktop: drie kolommen)
app/              — Next.js App Router
```
