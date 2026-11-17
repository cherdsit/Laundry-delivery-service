# ลำดับขึ้นใช้งานจริง (Go-live checklist)

ทุกขั้นนี้ยังไม่เคยทำกับบริการจริง เอกสารนี้เรียงลำดับให้ทำทีละขั้น ถ้าขั้นไหนพังให้หยุดและดูข้อความ error ก่อนไปต่อ

1. **สร้างโปรเจกต์ Supabase** เลือก region ใกล้ไทย (ถ้ามีให้เลือก) เปิดการสำรองข้อมูล แยกโปรเจกต์ทดสอบกับใช้งานจริง
2. **รัน SQL ตามลำดับ** `01` → `07` ใน SQL editor (ไฟล์ `03_seed.sql` ต้องแก้ที่อยู่/พิกัดร้านและระยะเวลาเครื่องให้เป็นของจริงก่อน) แล้วตรวจใน Dashboard: bucket `order-photos` เป็น Private, ตาราง `orders` และ `order_status_history` อยู่ใน publication `supabase_realtime`
3. **ตั้ง LINE** ตาม `LINE_SETUP.md` (Provider เดียว, LINE Login channel, OA + Messaging API, เพิ่มเพื่อน, rich menu)
4. **สร้าง LIFF app 4 อัน** (ลูกค้า, ไรเดอร์, พนักงาน, เจ้าของ) แต่ละอันมี Endpoint URL ของหน้าตัวเอง (`liff/customer`, `liff/rider`, `liff/staff`, `liff/owner`) และ LIFF ID ของตัวเอง
5. **ตั้งค่า `CONFIG` ในแต่ละหน้า** (Supabase URL, anon key, LIFF ID, URL ฟังก์ชันล็อกอิน; หน้าลูกค้าใส่ URL ฟังก์ชันชำระเงินด้วย) แล้ววางบน static hosting (https) อย่าลืมว่าถ้ายังเป็น `YOUR-...` หน้าจะเข้าโหมดทดลอง
6. **Deploy ฟังก์ชัน** `line-login`, `send-line-notifications`, `create-payment`, `stripe-webhook` (คำสั่งอยู่ที่หัวไฟล์ `index.ts` ของแต่ละตัว) และตั้ง secret ให้ครบ
7. **Stripe (ถ้าใช้):** ใช้ test key ก่อน เพิ่ม webhook endpoint ที่ชี้ไป `stripe-webhook` (events: `payment_intent.succeeded`, `payment_intent.payment_failed`) และตรวจว่าบัญชีรับ PromptPay ได้
8. **ตั้งบทบาท** เปิดหน้าเจ้าของด้วย LINE ของคุณก่อน (จะได้บทบาทลูกค้า) แล้วรัน `update profiles set role = 'owner' where id = '<uuid ของคุณ>';` ใน SQL editor จากนั้นให้พนักงานและไรเดอร์ล็อกอินหนึ่งครั้ง แล้วตั้งบทบาทของเขาในหน้า "ผู้ใช้" ของเจ้าของ
9. **ตั้งเวลาให้ตัวส่งข้อความ LINE ทำงาน** (ดู `LINE_SETUP.md` ข้อ 4)
10. **ทดสอบทั้งวงจรด้วยบัญชีจริง 3 บัญชี** ลูกค้า ไรเดอร์ พนักงาน: จอง → ไรเดอร์รับ → ถ่ายรูป → พนักงานใส่ผ้า/เริ่ม/จบเครื่อง → ไรเดอร์ส่ง → จ่ายเงินทดสอบ → ออเดอร์ปิด และเช็กว่าข้อความ LINE เข้าครบ 5 จังหวะ
11. **ก่อนเปิดจริง:** ตรวจเรื่อง PDPA (นโยบาย ความยินยอม), ภาษีและการเก็บเงิน, การจำกัดจำนวนครั้งของฟังก์ชันล็อกอิน, และเฝ้าดู `outbox_problems` / หน้าเจ้าของส่วนคำเตือนในช่วงแรก

---
ก่อนเริ่ม แนะนำให้รัน `bash tests/run_all.sh` ในเครื่องที่มี PostgreSQL เพื่อยืนยันว่าโค้ดทั้งชุดยังผ่านก่อนนำไปติดตั้ง (ไม่ได้แทนการทดสอบกับ Supabase, LINE และ Stripe จริง)
