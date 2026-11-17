# ตั้งค่า LINE สำหรับ "ตรงกมล ซัก-อบ-รีด" (ทีละขั้น)

> ชื่อเมนูและปุ่มใน LINE Developers Console / LINE Official Account Manager เปลี่ยนได้ตามเวอร์ชัน
> ข้อที่ผมยังไม่ได้ตรวจกับหน้าจอจริงมีเครื่องหมาย ⚠️ ให้เทียบกับเอกสารของ LINE ก่อนทำตาม

## 1) สร้างช่องทางใน LINE
1. เข้า LINE Developers Console สร้าง **Provider** หนึ่งอัน
   ⚠️ ให้ LINE Login และ Messaging API อยู่ **Provider เดียวกัน** เพราะ LINE user ID ผูกกับ Provider ถ้าแยกกัน ID ที่ได้ตอนล็อกอินจะใช้ส่งข้อความไม่ได้ (ตรวจในเอกสาร "user ID")
2. ใน Provider นั้น สร้าง **LINE Login channel** (ประเภท Web app) แล้วจด **Channel ID** (= `LINE_LOGIN_CHANNEL_ID`)
3. ในช่อง LINE Login เพิ่ม **LIFF app**
   - Endpoint URL = ที่อยู่เว็บแอปลูกค้าของคุณ (ต้องเป็น https) คือไฟล์ `liff/customer/index.html` ที่วางบน static hosting (Netlify, Cloudflare Pages, Firebase Hosting ฯลฯ) และต้องแก้ `CONFIG` ที่ต้นไฟล์ก่อน
   - Scope: เลือก `openid` และ `profile` (ไม่มี `openid` จะไม่ได้ ID token และ `liff.getIDToken()` จะว่าง)
   - จด **LIFF ID** (= `LIFF_ID`)
4. สร้าง **LINE Official Account** (ถ้ายังไม่มี) แล้วเปิดใช้ **Messaging API** ในหน้าตั้งค่าของ OA ให้ผูกกับ Provider เดียวกับข้อ 1
5. ในช่อง Messaging API กด **Issue** ที่ Channel access token (long-lived) แล้วจดเก็บ (= `LINE_CHANNEL_ACCESS_TOKEN`) **อย่าใส่ในโค้ดหน้าเว็บ**
6. ผูก OA กับช่อง LINE Login แล้วตั้ง **Add friend option** (ให้ขอเพิ่มเพื่อนตอนล็อกอิน) ⚠️ ผู้ใช้ต้องเป็นเพื่อนกับ OA ก่อนจึงจะได้ข้อความ push
7. ใน OA Manager ปิดข้อความตอบกลับอัตโนมัติถ้าไม่ต้องการ (ระบบนี้ไม่ใช้ webhook)

## 2) Rich menu (เมนูในแชต)
สร้างใน LINE Official Account Manager (ง่ายสุด) 3 ปุ่มแบบ "ลิงก์" ชี้ไปที่
- จองเครื่อง: `https://liff.line.me/<LIFF_ID>`
- ออเดอร์ของฉัน: `https://liff.line.me/<LIFF_ID>?page=orders`
- ติดต่อร้าน: ลิงก์โทรหรือแชตของร้าน

⚠️ การส่งพารามิเตอร์ `?order=` / `?page=` ผ่านลิงก์ LIFF ไปยังหน้าเว็บ ให้ทดสอบจริงและเทียบเอกสาร LIFF URL
ไรเดอร์: เปิดหน้าไรเดอร์ (`liff/rider/index.html`) ผ่านลิงก์ LIFF ของมัน และให้เจ้าของตั้งบทบาท `rider` ใน SQL ก่อน (ดู README) ไรเดอร์ต้องเพิ่มเพื่อนกับ OA ด้วยจึงจะได้ข้อความแจ้งงานใหม่ รันไฟล์ `06_storage_gps.sql` เพื่อสร้างที่เก็บรูปและตารางตำแหน่ง ⚠️ ตรวจใน Dashboard ว่า bucket `order-photos` เป็น Private และนโยบายถูกสร้างครบ
พนักงาน/เจ้าของ: ให้บันทึกลิงก์ `https://liff.line.me/<LIFF_ID>?page=jobs` (หรือหน้าของแต่ละบทบาท) ไว้ใน LINE ของตัวเอง แล้วกำหนดบทบาทด้วย SQL (ดู README)

## 3) ตั้งค่า Supabase
```bash
supabase functions deploy line-login --no-verify-jwt
supabase functions deploy send-line-notifications --no-verify-jwt
supabase secrets set \
  LINE_LOGIN_CHANNEL_ID=<Channel ID> \
  EMAIL_DOMAIN=line.<โดเมนของคุณ> \
  ALLOWED_ORIGIN=https://<โดเมนเว็บแอป LIFF> \
  WORKER_SECRET=<สุ่มยาว ๆ> \
  LINE_CHANNEL_ACCESS_TOKEN=<token> \
  LIFF_ID=<LIFF ID>
```
- `EMAIL_DOMAIN`: อีเมลภายในที่ระบบสร้างให้ผู้ใช้ LINE (ไม่เคยส่งเมลจริง) ใช้โดเมนที่คุณเป็นเจ้าของ ⚠️ ยังไม่ได้ทดสอบว่า Supabase จริงยอมรับโดเมนแปลก ๆ หรือไม่
- รัน SQL `04_outbox_worker.sql` ต่อจากไฟล์ 01-03

## 4) ให้ตัวส่งข้อความทำงาน
ตัวส่ง (`send-line-notifications`) ต้องถูกเรียกเป็นระยะ ทางเลือก:
- **ทดสอบมือ:** `curl -X POST https://<ref>.supabase.co/functions/v1/send-line-notifications -H "x-worker-secret: <WORKER_SECRET>"`
- **ตั้งเวลาทุกนาทีด้วย pg_cron + pg_net** ⚠️ ตัวอย่างนี้ยังไม่ได้ทดสอบ ตรวจรูปแบบคำสั่งและวิธีเก็บความลับ (Vault) กับเอกสาร Supabase:
  ```sql
  select cron.schedule('send-line', '* * * * *', $$
    select net.http_post(url := 'https://<ref>.supabase.co/functions/v1/send-line-notifications',
                         headers := '{"x-worker-secret": "<WORKER_SECRET>"}'::jsonb) $$);
  ```
- หรือใช้ Database Webhook (หน้า Dashboard) ตอนมีแถวใหม่ใน `notification_outbox` แล้วเพิ่ม cron สำรองสำหรับส่งซ้ำ

## 5) เช็กลิสต์ทดสอบจริง (ทำตามลำดับ)
1. เปิด `https://liff.line.me/<LIFF_ID>` ในแอป LINE → ล็อกอิน → ใน Supabase ต้องมีแถวใน `profiles` ที่ `line_user_id` ตรงกับของคุณ
2. เพิ่มเพื่อนกับ OA ด้วยบัญชีเดียวกัน
3. ทำการจองทดสอบ → ดู `select * from notification_outbox order by id desc;` ต้องมีแถวใหม่
4. เรียกตัวส่งด้วย curl → ข้อความต้องเข้า LINE และแถวมี `sent_at`
5. ลองบล็อก OA แล้วส่งอีกครั้ง: LINE อาจตอบ 200 แต่ข้อความไม่ถึง (ผู้ใช้ที่บล็อก/ไม่ใช่เพื่อนไม่ได้รับ) จึงไม่ควรถือว่า "ส่งแล้ว = ถึงมือ"
6. เช็กโควตาข้อความรายเดือนเป็นระยะ (Messaging API: quota และ consumption) และดู `select * from outbox_problems;`

## ความปลอดภัยและข้อควรระวัง
- ทุกคนที่ล็อกอินด้วย LINE ได้บทบาท `customer` เท่านั้น บทบาทอื่นกำหนดด้วย SQL โดยเจ้าของ
- ฟังก์ชัน `line-login` ยังไม่มีการจำกัดจำนวนครั้งต่อ IP ควรเปิด rate limit ของแพลตฟอร์มหรือ WAF ก่อนเปิดจริง
- เก็บ `LINE_CHANNEL_ACCESS_TOKEN`, `WORKER_SECRET`, service role key เป็นความลับ ห้ามอยู่ในหน้าเว็บ
- LINE user ID เป็นข้อมูลส่วนบุคคล ต้องแจ้งวัตถุประสงค์และขอความยินยอมตาม PDPA (ปรึกษาผู้เชี่ยวชาญ)
- ข้อความ push นับเข้าโควตา OA ระบบส่งเฉพาะ 5 จังหวะสำคัญของลูกค้า + แจ้งไรเดอร์เมื่อมีงาน

## ชำระเงินด้วย Stripe PromptPay (ดูรายละเอียดใน README)
```bash
supabase functions deploy create-payment --no-verify-jwt
supabase functions deploy stripe-webhook --no-verify-jwt
supabase secrets set STRIPE_SECRET_KEY=sk_test_... PAYMENT_EMAIL=receipts@<โดเมนร้าน> STRIPE_WEBHOOK_SECRET=whsec_...
```
แล้วใส่ URL `https://<ref>.supabase.co/functions/v1/create-payment` ใน `PAYMENT_FUNCTION_URL` ของหน้าลูกค้า ⚠️ ยังไม่ได้ยืนยันว่า Stripe บังคับอีเมลผู้จ่ายสำหรับ PromptPay หรือไม่ (ระบบส่งอีเมลของร้านทุกรายการ) ให้ทดสอบใน test mode ก่อน

## หน้าพนักงานและเจ้าของ
สร้าง LIFF app เพิ่มอีกสองอัน ชี้ไปที่ `liff/staff/` และ `liff/owner/` ตั้งบทบาท `staff` / `owner` ผ่านหน้าเจ้าของหรือ SQL (ดู `GO_LIVE.md`)
