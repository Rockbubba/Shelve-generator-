-- Register the running service in the existing Stillery Portal.
INSERT INTO service_link
  (slug, name, description, category, lan_url, tailnet_url, health_url, sort_order)
VALUES
  ('shelve-generator', 'Shelve generator',
   'Boekenkasten configureren met 3D-preview, CNC-bestanden en onderdelenlijst',
   'portaal', 'http://192.168.1.82:3013',
   'https://heimdall.tail5b31d1.ts.net:8450', 'http://127.0.0.1:3013/', 50)
ON CONFLICT (slug) DO UPDATE SET
  name = EXCLUDED.name, description = EXCLUDED.description,
  category = EXCLUDED.category, lan_url = EXCLUDED.lan_url,
  tailnet_url = EXCLUDED.tailnet_url, health_url = EXCLUDED.health_url,
  sort_order = EXCLUDED.sort_order, is_active = true, updated_at = now();
