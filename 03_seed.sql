-- Shop, six machines (2 x 27 kg, 4 x 17 kg) and the price table. Edit values to match the real shop.
insert into shop_settings (name, address_text, lat, lng)
values ('ตรงกมล ซัก-อบ-รีด', 'ที่อยู่ร้าน (ใส่ของจริง)', 13.7563, 100.5018);   -- coordinates are an example

insert into machines (name, capacity_kg) values
  ('เครื่อง 1', 27), ('เครื่อง 2', 27), ('เครื่อง 3', 17), ('เครื่อง 4', 17), ('เครื่อง 5', 17), ('เครื่อง 6', 17);

-- Prices are from the shop owner. Durations (minutes) are PLACEHOLDERS: replace with the real run times.
insert into service_prices (service, capacity_kg, tier, duration_min, price_satang) values
  ('washdry', 27, 1,  60, 12000), ('washdry', 27, 2,  90, 14000), ('washdry', 27, 3, 120, 16000),
  ('washdry', 17, 1,  60, 10000), ('washdry', 17, 2,  90, 12000), ('washdry', 17, 3, 120, 14000),
  ('dry',     27, 1,  30,  3000), ('dry',     27, 2,  45,  5000), ('dry',     27, 3,  60,  7000),
  ('dry',     17, 1,  30,  2000), ('dry',     17, 2,  45,  4000), ('dry',     17, 3,  60,  6000);
