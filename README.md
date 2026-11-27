<div dir="rtl">

# راست‌چین فارسی و مدیریت هوشمند متن دوزبانه برای Antigravity

[![Node.js](https://img.shields.io/badge/Node.js-18%2B-339933?style=flat-square&logo=node.js&logoColor=white)](https://nodejs.org/)
[![Zero Dependencies](https://img.shields.io/badge/Dependencies-Zero-0284c7?style=flat-square)](./package.json)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue?style=flat-square)](./LICENSE)
[![Telegram @kolandjs1](https://img.shields.io/badge/Telegram-%40kolandjs1-26A5E4?style=flat-square&logo=telegram&logoColor=white)](https://t.me/kolandjs1)

یک موتور کامل **راست‌چین‌سازی (RTL)** و **ایزوله‌سازی هوشمند متن دوزبانه (Smart Bidi)** برای هر دو نسخه **Antigravity Desktop** و **Antigravity IDE**؛ طراحی‌شده برای حل دائمی به‌هم‌ریختگی جملات فارسی هنگام ترکیب با کلمات انگلیسی، اعداد، مسیر فایل‌ها، دستورهای ترمینال و پرانتزها.

---

## امکانات و ویژگی‌ها

- **پشتیبانی از هر دو نسخه:** نصب هم‌زمان یا جداگانه روی **Antigravity Desktop** (`app.asar`) و **Antigravity IDE** (`resources/app/out`).
- **ایزوله‌سازی هوشمند متون دوزبانه (`LRI` / `PDI`):**
  - ترتیب صحیح عبارات فنی مثل `C++`، `C#`، `.NET 8`، `foo(a, b)`، `Array<string>` و فلگ‌های `--save-dev`
  - اصلاح پرانتزها و براکت‌های تودرتو بدون دزدیدن پرانتز فارسی بیرون؛ مثل `(مثل React 19)` و `(مثل تابع foo(x))`
  - نمایش درست اعداد علامت‌دار (`-5`، `+10`، `-۱۵`)، درصد و ارز (`-12.5%`، `$100`، `100%`)، تاریخ و زمان (`2026-11-27`، `۱۴۰۴/۰۹/۰۶`، `12:30:45`)، نسبت‌ها (`16:9`) و بازه‌ها (`۱۰ - ۲۰`، `v1.0 -> v2.0`)
  - ایزوله‌سازی لینک‌ها، ایمیل‌ها و مسیرهای ویندوز/لینوکس (`C:\Users\...`، `/usr/local/bin/node`)
  - بدون تغییر دادن Virtual DOM ری‌اکت و **پاک‌سازی خودکار کاراکترهای مخفی Bidi هنگام Copy/Paste**.
- **تشخیص هوشمند جهت بلوک‌ها حتی با شروع انگلیسی یا عدد:** عباراتی مانند `Antigravity یک ابزار عالی است` یا `1. npm install رو اجرا کن` یا `` `package.json` رو باز کن `` همچنان راست‌چین می‌شوند.
- **حفظ کامل بخش‌های چپ‌چین (LTR):** بلوک‌های کد (`<pre>` و `<code>`)، ویرایشگر `Monaco`، ترمینال (`xterm`)، فرمول‌های `KaTeX` و نمودارهای `Mermaid` کاملاً چپ‌چین و دست‌نخورده می‌مانند.
- **پایداری کامل در کادر تایپ (Lexical Editor):** بدون اختلال در حرکت مکان‌نما و تگ‌های `@mention`.
- **حفظ نیم‌فاصله (`ZWNJ`) و فونت استاندارد:** محدود کردن فونت فارسی (`Vazirmatn`) به بازه کاراکترهای فارسی/عربی و `U+200C-200F` تا کلماتی مثل «می‌شود» و «راست‌چین» نشکنند و فونت انگلیسی دست‌نخورده بماند.
- **پچر خالص Node.js برای `app.asar`:** بدون نیاز به `npm install` یا ابزارهای جانبی، همراه با محاسبه هش بلوکی `SHA-256`، حفظ فایل‌های `unpacked` (بدون باد کردن حجم فایل) و پاک‌سازی خودکار پچ‌های قدیمی متعارض (`Persian Gravity` و `mmnaderi/antigravity-rtl`).

---

## پیش‌نیازها

1. **[Node.js 18 یا بالاتر](https://nodejs.org/)** (روی سیستم نصب و در `PATH` باشد).
2. **فونت فارسی (توصیه‌شده):** نصب [فونت وزیرمتن (Vazirmatn)](https://github.com/rastikerdar/vazirmatn/releases) روی ویندوز، یا قرار دادن فایل `Vazirmatn-Variable.woff2` درون پوشه `assets/` کنار اسکریپت (در صورت وجود در سیستم، هنگام نصب به‌طور خودکار شناسایی می‌شود).

---

## راهنمای نصب (گام‌به‌گام)

### روش اول: اجرای سریع در ویندوز (پیشنهادی)

1. ریپازیتوری را کلون کنید یا از دکمه **Code -> Download ZIP** دانلود کرده و از حالت فشرده خارج کنید:
   <div dir="ltr">

   ```bash
   git clone https://github.com/Kolandone/antigravity-persian-rtl.git
   ```

   </div>
2. برای جلوگیری از خط فارسی در ترمینال ویندوز، منوی کنسول به زبان انگلیسی طراحی شده است؛ کافی است روی فایل `apply.cmd` دابل‌کلیک کنید.
3. در منو عدد `1` (`Install / Update Persian RTL`) را وارد کرده و **Enter** بزنید.
4. اگر Antigravity یا Antigravity IDE هنوز در پس‌زمینه (حتی در System Tray) باز باشد، برنامه از شما می‌پرسد که خودش آن را ببندد (`y/n`)؛ با زدن `y` برنامه بسته می‌شود، پچ نصب می‌شود و در پایان امکان اجرای مجدد آن به شما داده می‌شود.

> نکته: اگر قبلاً پچ‌های قدیمی مثل `Persian Gravity` یا `mmnaderi/antigravity-rtl` را نصب کرده باشید، نصب‌کننده به‌صورت خودکار نسخه پایه سالم را شناسایی کرده و آن‌ها را پاک‌سازی می‌کند.

### روش دوم: نصب از طریق خط فرمان (PowerShell / Terminal)

<div dir="ltr">

```powershell
git clone https://github.com/Kolandone/antigravity-persian-rtl.git
cd antigravity-persian-rtl

# بررسی وضعیت فعلی و پچ‌های نصب‌شده
node patcher.mjs status

# ابتدا Antigravity Desktop و IDE را ببندید، سپس نصب کنید:
node patcher.mjs install
```

</div>

در صورت تمایل می‌توانید فقط یکی از نسخه‌ها را هدف بگیرید:

<div dir="ltr">

```powershell
node patcher.mjs install --target desktop
node patcher.mjs install --target ide
```

</div>

---

## استفاده و پنل تنظیمات داخل برنامه

- **کلید میانبر:** با فشردن `Alt + R` می‌توانید راست‌چین فارسی را در لحظه روشن یا خاموش کنید.
- **پنل تنظیمات فارسی:** از دکمه `⇄ فارسی` در نوار وضعیت پایین (در IDE) یا دکمه شناور پایین صفحه (در Desktop) پنل تنظیمات را باز کنید:
  - **حالت جهت‌دهی:**
    - `راست‌چین کامل`: تمام متن مکالمه و کادر ورودی راست‌چین است (بجز کد، ترمینال و بخش‌های فنی).
    - `هوشمند دوزبانه`: پاراگراف‌های دارای حروف فارسی راست‌چین و پاراگراف‌های کاملاً انگلیسی چپ‌چین می‌شوند.
  - **ایزوله‌سازی انگلیسی و اعداد (Bidi):** روشن/خاموش کردن موتور `LRI/PDI`.
  - **فونت فارسی، فاصله خطوط (`1.4` تا `2.2`) و اندازه متن:** با ذخیره خودکار در مسیر `~/.ag-persian-rtl.json`.

---

## به‌روزرسانی و حذف (Uninstall)

- **پس از آپدیت رسمی Antigravity:** آپدیت برنامه فایل‌های هسته را جایگزین می‌کند؛ کافی است دوباره `apply.cmd` را اجرا کرده و گزینه `1` را بزنید (پچر به‌صورت خودکار بکاپ نسخه جدید را ذخیره و پچ را اعمال می‌کند).
- **بازگشت به حالت کارخانه‌ای:** فایل `apply.cmd` را اجرا کرده و گزینه `2` را بزنید، یا دستور زیر را اجرا کنید:

<div dir="ltr">

```powershell
node patcher.mjs uninstall
```

</div>

---

## تست و پیش‌نمایش

برای اجرای تست‌های خودکار Bidi و تست سلامت پچ ASAR:

<div dir="ltr">

```powershell
npm test
```

</div>

همچنین می‌توانید فایل `test/preview.html` را مستقیماً در مرورگر باز کنید تا نمایش جملات ترکیبی، جدول‌ها، نقل‌قول‌ها، کدها و کادر تایپ را به‌صورت زنده ببینید.

---

## کانال تلگرام و پشتیبانی

برای دریافت آپدیت‌ها، پروژه‌های جدید و ابزارهای بیشتر عضو کانال تلگرام شوید:

- **Telegram:** [@kolandjs1](https://t.me/kolandjs1)
- **GitHub:** [Kolandone/antigravity-persian-rtl](https://github.com/Kolandone/antigravity-persian-rtl)

</div>
