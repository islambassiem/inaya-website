# Contact form — how to connect it

**Package:** `inaya-site-2026-12-17-248523b` · **Pages:** `/contact/` and `/en/contact/`

> **Read this before launch.** The contact form is a design preview. It checks the fields and then shows
> «تم استلام استفسارك» / "received", but **it sends nothing and saves nothing**. Before the site goes live, either
> connect it (this guide) or hide it (section 1).

## ملخص بالعربية

نموذج «استفسارات» في صفحة التواصل **غير مرتبط بأي جهة حتى الآن**: يظهر للزائر أن الاستفسار وصل، لكنه لا يُرسل
ولا يُحفظ. قبل إطلاق الموقع يجب ربط النموذج أو إخفاؤه (القسم 1).

يشرح هذا الملف طريقة مجانية: يُرسل النموذج البيانات إلى Google Apps Script، فيرسلها **مباشرةً إلى البريد الإلكتروني
المعتمد للكليات**. وحفظ نسخة في جدول Google Sheet **اختياري** وليس شرطًا:

- **الخيار أ — بريد إلكتروني فقط (دون Google Sheet):** يصل كل استفسار رسالةً إلى بريد الكليات، ولا يُحفظ في أي جدول.
  الكود الجاهز في القسم 4.2 أ.
- **الخيار ب — بريد إلكتروني + سجل في Google Sheet:** الرسالة نفسها، ونسخة في جدول للمتابعة والأرشفة. الكود في القسم
  4.2 ب.

1. إنشاء مشروع Apps Script بحساب Google **تملكه الكليات**، وليس حسابًا شخصيًا (القسم 4.1).
2. لصق الكود الجاهز للخيار المختار، وكتابة بريد الاستلام في الإعدادات، ثم نشره والحصول على رابط ينتهي بـ ‎`/exec`‎
   (القسم 4).
3. تعديل ملف JavaScript وصفحتي التواصل وإعداد الحماية على الخادم (القسم 5).
4. تجربة النموذج بالعربية والإنجليزية (القسم 7).

هذه الطريقة اختيارية. يمكن استخدام خدمة أخرى أو خادم الكليات (القسم 8). والأسهل: أرسلوا إلينا رابط ‎`/exec`‎
ونجهّز حزمة جديدة والنموذج مرتبط فيها (القسم 10).

## 1. If you are not connecting it now: hide the form

In **both** `site/contact/index.html` and `site/en/contact/index.html`, find:

```html
<section class="section band-paper" id="enquiries" aria-labelledby="enquiries-h">
```

and add the word `hidden`:

```html
<section class="section band-paper" id="enquiries" aria-labelledby="enquiries-h" hidden>
```

The phone, email and map stay on the page. Remove `hidden` when the form is connected.

## 2. How the free method works

Every enquiry is **sent straight to the colleges' email address**. Keeping a copy in a Google Sheet is **optional**:

- **Option A — email only (no Google Sheet).** Each enquiry arrives as an email; nothing is stored in a spreadsheet.
  Code: section 4.2 A.
- **Option B — email + a Google Sheet record.** The same email, plus one row per enquiry in a Sheet for follow-up and
  archive. Code: section 4.2 B.

Both options use the same website changes (section 5) and the same address format.

```text
Visitor fills in the form
   │  POST (name, email, mobile, type, message, consent, lang)
   ▼
Google Apps Script web app   https://script.google.com/macros/s/…/exec
   ├─ checks the fields and the spam trap
   ├─ sends an email to the colleges    ← "Reply" answers the visitor
   └─ (option B only) adds a row to a Google Sheet
   │  JSON: {"status":"success"} or {"status":"error"}
   ▼
The page shows its success or failure message
```

**You need:** a Google account owned by the colleges (not an employee's personal one), an address that receives the
enquiries, and access to the website files and the server's configuration.

**Cost and limits:** no charge. Google limits script emails to 100 recipients a day for a Gmail account and 1,500 for
a paid Google Workspace account (checked 2026-12-16; Google may change this, see
<https://developers.google.com/apps-script/guides/services/quotas>). Over the limit the email fails: with option A the
visitor then sees the failure message (with the phone and email to use instead); with option B the enquiry is still
saved in the Sheet with `No` in the "Email sent" column.

## 3. What changes

```text
Google (new, in the colleges' account)
└─ Apps Script project → Code.gs               section 4
   (option B: the project sits inside a Google Sheet "Inaya website enquiries")

Website
├─ assets/js/contact-form.live-1.js            NEW: edited copy of contact-form.<hash>.js   5.1
├─ contact/index.html                          2 small edits                                5.2
├─ en/contact/index.html                       the same 2 edits                             5.2
└─ server security header (one of these)       1 edit                                       5.3
   ├─ .htaccess                                Apache
   ├─ inaya.conf                               nginx
   └─ _headers                                 Netlify / Cloudflare Pages
```

Nothing else changes. Check the package with `CHECKSUMS.sha256` **before** you start: the files you edit will no longer
match it. Keep a copy of each original.

## 4. Google side

### 4.1 Create the project

Sign in with the colleges' Google account, then:

- **Option A (email only):** open <https://script.google.com>, choose **New project** and name it
  `Inaya website enquiries`. No Sheet is needed.
- **Option B (email + Sheet):** create a Sheet named `Inaya website enquiries`, keep its first tab for the enquiries
  (the script writes the column titles with the first enquiry), and open **Extensions → Apps Script** from the Sheet.

### 4.2 Add the code

In the Apps Script editor, delete what is in `Code.gs`, paste **one** of the two versions below (A or B) and save.

#### 4.2 A — email only (no Google Sheet)

```js
/** Inaya Medical Colleges: contact form → email only. */
var TYPES = {
    admission: "القبول والتسجيل / Admission",
    tuition: "الرسوم الدراسية / Tuition",
    academic: "الشؤون الأكاديمية / Academic affairs",
    other: "أخرى / Other",
};

function doPost(e) {
    var p = (e && e.parameter) || {};

    // Spam trap: people never see this field. Answer "success" so a bot learns nothing.
    if (p.website) return reply("success");

    var name = clean(p.name, 120).replace(/\s+/g, " ");
    var email = clean(p.email, 160);
    var mobile = clean(p.mobile, 20).replace(/[\s-]/g, "");
    var type = Object.prototype.hasOwnProperty.call(TYPES, p.type) ? TYPES[p.type] : "";
    var message = clean(p.message, 5000);
    var lang = p.lang === "en" ? "English" : "العربية";

    var valid =
        name &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
        /^(05\d{8}|\+9665\d{8})$/.test(mobile) &&
        type &&
        message &&
        p.consent === "on";
    if (!valid) return reply("error");

    try {
        MailApp.sendEmail({
            to: PropertiesService.getScriptProperties().getProperty("RECIPIENT_EMAIL"),
            replyTo: email,
            name: "Inaya website",
            subject: "استفسار من الموقع: " + type,
            htmlBody:
                '<div dir="auto"><h3>استفسار جديد من الموقع</h3>' +
                line("الاسم", name) +
                line("البريد الإلكتروني", email) +
                line("الجوال", mobile) +
                line("نوع الاستفسار", type) +
                line("الرسالة", message) +
                line("لغة الصفحة", lang) +
                "</div>",
        });
        return reply("success");
    } catch (err) {
        console.error("Email failed: " + err);
        return reply("error");
    }
}

function clean(value, max) {
    return String(value || "")
        .trim()
        .slice(0, max);
}

// Visitor text is escaped, so it cannot add links or HTML to the email.
function line(label, value) {
    var safe = value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/\r?\n/g, "<br>");
    return "<p><b>" + label + ":</b><br>" + safe + "</p>";
}

function reply(status) {
    return ContentService.createTextOutput(JSON.stringify({ status: status })).setMimeType(ContentService.MimeType.JSON);
}
```

The visitor sees the success message only after the email has been handed to Google for delivery.

#### 4.2 B — email + Google Sheet record

```js
/** Inaya Medical Colleges: contact form → Google Sheet + email. */
var TYPES = {
    admission: "القبول والتسجيل / Admission",
    tuition: "الرسوم الدراسية / Tuition",
    academic: "الشؤون الأكاديمية / Academic affairs",
    other: "أخرى / Other",
};
var COLUMNS = ["Date", "Name", "Email", "Mobile", "Type", "Message", "Language", "Email sent"];

function doPost(e) {
    var p = (e && e.parameter) || {};

    // Spam trap: people never see this field. Answer "success" so a bot learns nothing.
    if (p.website) return reply("success");

    var name = clean(p.name, 120).replace(/\s+/g, " ");
    var email = clean(p.email, 160);
    var mobile = clean(p.mobile, 20).replace(/[\s-]/g, "");
    var type = Object.prototype.hasOwnProperty.call(TYPES, p.type) ? TYPES[p.type] : "";
    var message = clean(p.message, 5000);
    var lang = p.lang === "en" ? "en" : "ar";

    var valid =
        name &&
        /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) &&
        /^(05\d{8}|\+9665\d{8})$/.test(mobile) &&
        type &&
        message &&
        p.consent === "on";
    if (!valid) return reply("error");

    var emailed = false;
    try {
        MailApp.sendEmail({
            to: PropertiesService.getScriptProperties().getProperty("RECIPIENT_EMAIL"),
            replyTo: email,
            name: "Inaya website",
            subject: "استفسار من الموقع: " + type,
            htmlBody:
                '<div dir="auto"><h3>استفسار جديد من الموقع</h3>' +
                line("الاسم", name) +
                line("البريد الإلكتروني", email) +
                line("الجوال", mobile) +
                line("نوع الاستفسار", type) +
                line("الرسالة", message) +
                "</div>",
        });
        emailed = true;
    } catch (err) {
        console.error("Email failed: " + err);
    }

    var saved = false;
    try {
        var sheet = SpreadsheetApp.getActiveSpreadsheet().getSheets()[0];
        if (sheet.getLastRow() === 0) sheet.appendRow(COLUMNS);
        sheet.appendRow([
            new Date(),
            text(name),
            text(email),
            text(mobile),
            text(type),
            text(message),
            lang,
            emailed ? "Yes" : "No",
        ]);
        saved = true;
    } catch (err) {
        console.error("Sheet failed: " + err);
    }

    // "Received" is true when at least one copy exists.
    return reply(saved || emailed ? "success" : "error");
}

function clean(value, max) {
    return String(value || "")
        .trim()
        .slice(0, max);
}

// A leading apostrophe keeps the cell as text: 05… keeps its zero and "=…" never runs as a formula.
function text(value) {
    return "'" + value;
}

// Visitor text is escaped, so it cannot add links or HTML to the email.
function line(label, value) {
    var safe = value
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/\r?\n/g, "<br>");
    return "<p><b>" + label + ":</b><br>" + safe + "</p>";
}

function reply(status) {
    return ContentService.createTextOutput(JSON.stringify({ status: status })).setMimeType(ContentService.MimeType.JSON);
}
```

### 4.3 Set the receiving address

**Project Settings (gear icon) → Script Properties → Add script property:**

| Property | Value |
|---|---|
| `RECIPIENT_EMAIL` | the address that receives the enquiries |

It stays out of the code, so it can be changed later without publishing again.

### 4.4 Publish it

1. **Deploy → New deployment → Web app.**
2. **Execute as:** Me. **Who has access:** Anyone. (With any other choice, visitors get a Google sign-in page and the
   form fails. If "Anyone" is missing, the Workspace administrator has to allow it.)
3. **Deploy**, then approve the permissions: it needs to send email (and, with option B, to edit the Sheet). Google may warn that the app is
   not verified, because you wrote it yourself. Continue only if the account and project name shown are yours.
4. Copy the **Web app URL**. It ends in `/exec`. Do not use the `/dev` test address: it works only for editors.

**Changing the code later:** Deploy → Manage deployments → Edit (pencil) → Version: **New version** → Deploy. This keeps
the same address. "New deployment" creates a different one.

## 5. Website side

### 5.1 The script

1. In `assets/js/`, copy `contact-form.2d4840e3.js` to a new file, `contact-form.live-1.js`. Do not edit the original: browsers keep
   files in this folder for a year. If you change your copy after launch, name it `live-2`, and so on.
2. In the new file, find this line:

```js
    const controls = [...form.querySelectorAll("input, select, textarea")];
```

Replace it with this, so that the spam trap is not treated as a required field:

```js
    const controls = [...form.querySelectorAll("input:not([data-trap]), select, textarea")];
```

3. Find this block:

```js
        summary.hidden = true;
        setBusy(true);
        const fails = new URLSearchParams(window.location.search).get("enquiry") === "fail";
        window.setTimeout(() => {
            setBusy(false);
            if (fails) {
                failPanel.hidden = false;
                failPanel.focus();
            } else {
                form.reset();
                fieldset.hidden = true;
                ok.hidden = false;
                ok.focus();
            }
        }, 900);
```

Replace it with this, with your own `/exec` address in the first line:

```js
        const ENDPOINT = "https://script.google.com/macros/s/PASTE-YOUR-ID/exec";
        summary.hidden = true;
        // Read the fields before setBusy(): it disables them, and disabled fields are not sent.
        const data = new URLSearchParams(new FormData(form));
        data.set("lang", document.documentElement.lang);
        setBusy(true);
        fetch(ENDPOINT, { method: "POST", body: data, credentials: "omit", signal: AbortSignal.timeout(30000) })
            .then((response) => response.json())
            .then((result) => {
                if (result.status !== "success") throw new Error("not accepted");
                setBusy(false);
                form.reset();
                fieldset.hidden = true;
                ok.hidden = false;
                ok.focus();
            })
            .catch(() => {
                setBusy(false);
                failPanel.hidden = false;
                failPanel.focus();
            });
```

Do not add a `Content-Type` header or send JSON: the browser would first send a check request that Apps Script does not
answer, and every enquiry would fail.

### 5.2 The two pages

Make both edits in `contact/index.html` **and** `en/contact/index.html`.

**a) Load the new script.** Near the end of the file, find:

```html
<script src="/assets/js/contact-form.2d4840e3.js" defer></script>
```

Replace it with:

```html
<script src="/assets/js/contact-form.live-1.js" defer></script>
```

**b) Add the spam trap.** Find:

```html
<fieldset class="form-fields">
```

Replace it with:

```html
<fieldset class="form-fields">
    <div hidden><input name="website" type="text" tabindex="-1" autocomplete="off" aria-hidden="true" data-trap /></div>
```

If you hid the form (section 1), remove `hidden` from the `<section>` now.

### 5.3 The security header

The site may only contact itself, so the browser blocks Google until you allow it. In the `Content-Security-Policy` of the
file your server uses, find:

```text
connect-src 'self';
```

Replace it with (both addresses are needed: Google answers from the second one):

```text
connect-src 'self' https://script.google.com https://script.googleusercontent.com;
```

| Server | File | Then |
|---|---|---|
| Apache | `.htaccess` in the web root | nothing to restart |
| nginx | `inaya.conf` (from `server-configs/nginx/`) | `nginx -t`, then reload |
| Netlify / Cloudflare Pages | `_headers` | publish again |

Change only `connect-src`. Leave `form-action 'none'` as it is: the form sends with `fetch`, so that rule does not affect it.

## 6. Spam protection

The steps above include a hidden trap field and checks in `Code.gs`. They stop simple bots only. The `/exec` address is
visible in the page, so anyone can post to it directly. If spam arrives, add **Cloudflare Turnstile**, a free captcha:

1. In the colleges' Cloudflare account, open **Turnstile**, add a widget for `inaya.edu.sa` and copy its **site key**
   (public) and **secret key** (private).
2. In both contact pages, find:

```html
<button type="submit" class="btn btn-primary form-submit">
```

and replace it with (your site key in place of `YOUR-SITE-KEY`):

```html
<div class="cf-turnstile" data-sitekey="YOUR-SITE-KEY"></div>
<button type="submit" class="btn btn-primary form-submit">
```

3. In both pages, add this line directly after the `contact-form.live-1.js` script line:

```html
<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" defer></script>
```

4. In your copy of the script (name it `live-2` if `live-1` is already online), a used captcha must be renewed after a
   failure. Find:

```js
            .catch(() => {
                setBusy(false);
```

and replace it with:

```js
            .catch(() => {
                setBusy(false);
                if (window.turnstile) window.turnstile.reset();
```

5. In the security header (the same file as 5.3), make two more edits:

| Find | Replace with |
|---|---|
| `script-src 'self';` | `script-src 'self' https://challenges.cloudflare.com;` |
| `frame-src https://www.google.com;` | `frame-src https://www.google.com https://challenges.cloudflare.com;` |

6. In Apps Script, add the Script Property `TURNSTILE_SECRET` with the secret key. In `Code.gs`, find:

```js
    if (!valid) return reply("error");
```

and replace it with:

```js
    if (!valid) return reply("error");
    if (!isHuman(p["cf-turnstile-response"])) return reply("error");
```

Then add this function at the end of the file:

```js
function isHuman(token) {
    if (!token) return false;
    try {
        var answer = UrlFetchApp.fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
            method: "post",
            payload: {
                secret: PropertiesService.getScriptProperties().getProperty("TURNSTILE_SECRET"),
                response: token,
            },
        });
        return JSON.parse(answer.getContentText()).success === true;
    } catch (err) {
        console.error("Captcha check failed: " + err);
        return false;
    }
}
```

7. In the Apps Script editor, choose `isHuman` and press **Run** once, to approve the new permission (contacting an outside
   service). Because the function returns at once without a token, this only asks for permission. Then publish a
   **New version** (4.4).

Never put the **secret key** in the website or in `Code.gs`: keep it in Script Properties.

## 7. Test, fix, undo

**Test on the real address, in Arabic and in English:**

- [ ] Send the form empty: the error messages appear and nothing is sent.
- [ ] Send a real enquiry: the success message appears and the email arrives (check Spam). With option B, a row is
      also in the Sheet.
- [ ] "Reply" in that email is addressed to the visitor.
- [ ] Option B only: the mobile number in the Sheet still starts with `0`.
- [ ] Disconnect from the internet and send: the failure message appears with the phone and email.

| Problem | Likely cause |
|---|---|
| The browser console (F12) says the connection violates the Content Security Policy | 5.3 is missing, or the server still sends the old header |
| Success appears, but no email (and no row) | The page still loads the old script (5.2 a) |
| Always the failure message | "Who has access" is not **Anyone**, the address is the `/dev` one, or `Code.gs` was not published. With option A, also `RECIPIENT_EMAIL` missing or the daily limit reached |
| A code change has no effect | It was saved but not published as a **New version** (4.4) |
| Option B: row saved, "Email sent" is `No` | `RECIPIENT_EMAIL` is missing or wrong, or the daily limit was reached. See **Executions** in Apps Script |
| "Not accepted" for a valid visitor | Only Saudi mobiles are accepted: `05XXXXXXXX` or `+9665XXXXXXXX` |

On a very slow connection the visitor may see the failure message although the enquiry was sent; a second try then
sends a second email (and, with option B, a second row).

**Undo:** put back the original pages and server file. The form is then a preview again, so hide it (section 1). To stop
receiving at once: Apps Script → Deploy → Manage deployments → Archive.

## 8. Other ways

| Way | Good when | Keep in mind |
|---|---|---|
| **Google Apps Script** (this guide) | Free and quick: email only (A), or email plus a Sheet record (B) | Daily email limit; with B, data is also held in Google Sheets |
| **The colleges' own server** (PHP, Node, .NET) | IT wants the data in-house or in an existing system | Needs development, email set-up and upkeep. On the same domain, 5.3 is not needed |
| **A form service** (Formspree, Web3Forms and similar) | Nobody wants to look after code | Free plans are limited; data is held by that company; allow its address in 5.3 |
| **Microsoft 365** (Forms or Power Automate) | The colleges already use Microsoft 365 | Forms has its own page and design; a web-request flow may need a paid licence |

For your own server, the script in 5.1 works unchanged except for the `ENDPOINT` address. The server must:

- accept `POST` as `application/x-www-form-urlencoded` with `name`, `email`, `mobile`, `type` (`admission`, `tuition`,
  `academic` or `other`), `message`, `consent` (`on`), `lang` (`ar` or `en`) and `website` (the trap: must be empty);
- check every field again, and escape the text before putting it in an email or a page;
- answer with JSON: `{"status":"success"}` only when the enquiry is really stored or sent, otherwise
  `{"status":"error"}`;
- if it is on another domain, send `Access-Control-Allow-Origin: https://inaya.edu.sa`.

A form service may use other field names and another answer, so 5.1 must be adapted to its documentation.

## 9. Privacy

The form collects names, emails and mobile numbers. Before launch, the colleges should decide:

- who reads the enquiry mailbox, and (option B) who can open the Sheet (named staff only, never "anyone with the link");
- how long enquiries are kept, and who deletes old ones;
- whether storing them with Google, or any other outside company, meets the Saudi Personal Data Protection Law (PDPL) and
  college policy. This guide is not legal advice.

The form tells visitors their data is used only to answer the enquiry. Do not use it for marketing.

## 10. The permanent route (recommended)

Edits made by hand are **lost when a newer package is uploaded**. Once the method is chosen, do section 4 only and send the
site build team the `/exec` address (or your own server's address). We build it into the site, test it and send a new
package, and you can skip section 5.
