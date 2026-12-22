# دليل ربط GitHub ونشر التحديثات التلقائية لبرنامج الويندوز

برنامج الويندوز (`Mabyaat ERP`) مدمج فيه الآن نظام التحديث التلقائي (`electron-updater`):
- يفحص التحديثات تلقائياً عند فتح البرنامج وكل 4 ساعات في الخلفية من **GitHub Releases**.
- يحمّل التحديث تلقائياً ويعرض شريطاً في أعلى البرنامج مع زر **"إعادة التشغيل والتثبيت الآن"**.
- بياناتك وإعداداتك لا تضيع أبداً لأنها محفوظة في Supabase وذاكرة التطبيق المحلية.

---

## الخطوة 1: ربط المشروع بحسابك في GitHub (مرة واحدة فقط)

1. أنشئ مستودعاً جديداً (Repository) على حسابك في [github.com/new](https://github.com/new) باسم `mabyaat-erp` (اجعله **Public** ليعمل التحديث التلقائي مجاناً بدون توكن، أو **Private** مع إعداد token).
2. تم ربط ملف `package.json` بحسابك:
   ```json
   "owner": "hasskoo95-debug"
   ```
3. تم ربط المستودع `https://github.com/hasskoo95-debug/mabyaat-erp.git`، ولرفع أي تحديث:
   ```bash
   git add .
   git commit -m "Release v1.2.2"
   git branch -M main
   git push -u origin main
   ```

---

## الخطوة 2: كيف ترفع أي تحديث جديد مستقبلاً (طريقتان سهلتان)

### الطريقة الأسهل (تلقائياً عبر GitHub Actions):
1. أضف الأسرار التالية في مستودعك على GitHub (`Settings → Secrets and variables → Actions`):
   - `VITE_SUPABASE_URL`
   - `VITE_SUPABASE_ANON_KEY`
2. كل ما تعمل تعديل جديد، ارفع رقم الإصدار في `package.json` (مثلاً من `1.2.1` إلى `1.2.2`)، ثم نفّذ:
   ```bash
   git add .
   git commit -m "Release v1.2.2"
   git tag v1.2.2
   git push origin main --tags
   ```
3. خلال دقائق يقوم GitHub ببناء `Mabyaat ERP Setup 1.2.2.exe` وملف `latest.yml` ونشرهما في **Releases** تلقائياً، وسيصل التحديث لجميع أجهزة الويندوز فوراً!

### الطريقة اليدوية (من جهازك بدون GitHub Actions):
1. عدّل رقم `"version"` في `package.json` (مثلاً `1.2.2`).
2. شغّل أمر البناء:
   ```bash
   npm.cmd run dist:win
   ```
3. ادخل صفحة **Releases → Draft a new release** في مستودعك على GitHub:
   - اكتب Tag: `v1.2.2`
   - ارفع **ثلاثة ملفات** من مجلد `release/`:
     1. `Mabyaat ERP Setup 1.2.2.exe`
     2. `Mabyaat ERP Setup 1.2.2.exe.blockmap`
     3. `latest.yml`  *(مهم جداً — بدونه لا يكتشف البرنامج التحديث!)*
   - اضغط **Publish release**.
