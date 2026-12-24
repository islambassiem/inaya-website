# Inaya Medical Colleges website — deployment guide

**Package:** `inaya-site-2026-12-17-248523b` · **Build:** `248523b` (2026-12-17) · **Environment:** production
**Site address:** https://inaya.edu.sa/ (Arabic at `/`, English at `/en/`)

## ملخص بالعربية

هذه الحزمة هي الموقع الجديد لكليات العناية الطبية جاهزًا للرفع: ملفات ثابتة (HTML وCSS
وJavaScript وصور ومستندات) بلا قاعدة بيانات ولا PHP. المطلوب من فريق الاستضافة:

1. أخذ نسخة احتياطية كاملة من موقع WordPress الحالي (الملفات وقاعدة البيانات).
2. إزالة WordPress من المجلد الجذر للنطاق `inaya.edu.sa` — لا تُدمج الملفات الجديدة مع ملفات WordPress.
3. رفع **محتويات** المجلد `site/` كما هي إلى المجلد الجذر، ومنها الملف المخفي `.htaccess`.
4. إبقاء شهادة HTTPS والتحويل من `http` و`www` إلى `https://inaya.edu.sa`.
5. ضبط إعدادات الخادم على مستوى المضيف الافتراضي (vhost): إخفاء إصدار الخادم في Apache
   (`ServerTokens Prod` و`ServerSignature Off` و`TraceEnable Off`)، وإبقاء التحويل من `http` و`www`
   إلى `https://inaya.edu.sa`، وتطبيق إعدادات TLS الوسيطة من Mozilla (`TLSv1.2` و`TLSv1.3`).
   تنتهي صلاحية الشهادة الحالية (`*.inaya.edu.sa` من GlobalSign) في 2027-01-23.

لا تُعدَّل أي ملفات داخل الحزمة يدويًا؛ أي تعديل يتم في المستودع ثم تُبنى حزمة جديدة.
الاستثناء الوحيد هو نموذج التواصل: **لا يُرسل شيئًا حاليًا مع أنه يُظهر رسالة نجاح**، ويجب ربطه أو إخفاؤه قبل
الإطلاق حسب الملف `CONTACT-FORM-SETUP.md`.
التفاصيل الكاملة بالإنجليزية أدناه.

## 1. What is in this package

| Path | What it is |
|---|---|
| `site/` | The website. Upload **its contents** to the web root. Includes `.htaccess` (hidden file, used by Apache only). |
| `source/` | The buildable source of the site (Node.js 22 or newer). Edit it and rebuild; `site/` is its output. |
| `EDITING-GUIDE.md` | How to change the menu, pages and text, and rebuild the site (English with an Arabic summary). |
| `server-configs/apache/.htaccess` | Same file as `site/.htaccess` — redirects, security headers, caching, MIME types, error pages. |
| `server-configs/nginx/inaya.conf` | The same rules for nginx (a `conf.d` include). |
| `server-configs/netlify-cloudflare/` | `_headers` + `_redirects` for Netlify or Cloudflare Pages. |
| `RELEASE-NOTES.md` | What is in this website build and what is still open. |
| `CONTACT-FORM-SETUP.md` | How to connect the contact form (free Google method, with code), or hide it. **Read before launch.** |
| `CHECKSUMS.sha256` | SHA-256 of every file, to confirm the upload is complete. |
| `VERSION.txt` | Build commit, date and counts. |

The site is **static**: 104 HTML documents (51 Arabic + 51 English, plus the two 404 pages) and
1426 files in total (92.7 MB). No PHP, no database, no server-side form handling, and the site sets no
cookies. The contact page's enquiry form is not connected yet: **it shows a success message but
sends nothing**. Connect it or hide it before launch (`CONTACT-FORM-SETUP.md`). All fonts, scripts and images are served from the site itself.
The one third party is the Google Maps frame at the foot of the two contact pages (`https://www.google.com`,
sandboxed, loaded only when a visitor scrolls to it); the security headers' `frame-src` allows that origin
and no other.

## 2. Server requirements

Any one of:

- **Apache 2.4** with `AllowOverride All` for the web root and the modules `mod_rewrite`, `mod_alias`,
  `mod_headers`, `mod_mime` (`mod_brotli` or `mod_deflate` recommended).
  `Options -Indexes` and `<If>` in the `.htaccess` need `AllowOverride All` — with less, Apache answers 500.
- **nginx** (any current stable): include `server-configs/nginx/inaya.conf` inside `http { }`.
- **Netlify / Cloudflare Pages**: publish `site/` and copy the two files from `server-configs/netlify-cloudflare/`
  into it. Cloudflare Pages cannot return 410 from `_redirects`; those old URLs get the 404 page instead (acceptable).

Plus: a valid TLS certificate for `inaya.edu.sa` and `www.inaya.edu.sa`, `http → https` and `www → apex`
redirects at the server (keep them at the server level).

### 2.1 Vhost / server level (outside the package)

The `.htaccess` and the nginx include cannot hide the server banner, disable TRACE or set TLS. Apply these once in
the virtual host (or `httpd.conf` / `nginx.conf`), not in the package:

Apache:

```apache
ServerTokens Prod
ServerSignature Off
TraceEnable Off

# http → https and www → apex (one hop)
<VirtualHost *:80>
    ServerName inaya.edu.sa
    ServerAlias www.inaya.edu.sa
    Redirect permanent / https://inaya.edu.sa/
</VirtualHost>

# https://www → apex; reuse the certificate of the apex vhost
<VirtualHost *:443>
    ServerName www.inaya.edu.sa
    Redirect permanent / https://inaya.edu.sa/
</VirtualHost>

# Mozilla "intermediate" TLS profile
SSLProtocol -all +TLSv1.2 +TLSv1.3
SSLHonorCipherOrder off
SSLUseStapling on
SSLStaplingCache "shmcb:logs/ssl_stapling(32768)"
```

nginx (`http { }` level, unless the server already sets them):

```nginx
server_tokens off;
ssl_protocols TLSv1.2 TLSv1.3;
ssl_stapling on;
```

The generated nginx server block already carries `server_tokens off;`; the http→https and www→apex server blocks are
in the same file, commented. The certificate is `*.inaya.edu.sa` (GlobalSign) and expires **2027-01-23** —
renew it before that date.

## 3. Deploy steps

1. **Back up the current site** — the WordPress files *and* its database. This is the rollback.
2. **Verify the package:** `sha256sum -c CHECKSUMS.sha256` (Linux) — every line must say `OK`.
3. **Empty the web root.** Remove WordPress from the virtual host that answers `https://inaya.edu.sa/`.
   Do **not** copy the new files on top of WordPress: WordPress' own `.htaccess`/`index.php` would keep
   answering, and its "404 guess" sends every `/en/<page>/` address into the Arabic pages.
4. **Upload the contents of `site/`** to the web root, keeping the folder structure. Many FTP clients hide
   files whose name starts with a dot — make sure `.htaccess` is uploaded (Apache only).
   - nginx: set `root` in `inaya.conf` to the web root and add your `ssl_certificate` lines; `nginx -t`; reload.
   - Netlify / Cloudflare Pages: see section 2.
5. **Check in a browser:** `/`, `/en/`, a program page, the tuition page, and an old address such as
   `/ar/finance/` (must land on the payment page). Also confirm that the security headers are present and that
   directory listing is off.

Do not edit files in `site/` by hand. Any change is made in `source/` (or the source repository) and rebuilt
(`EDITING-GUIDE.md`); a new package is built from the source repository. The one exception is the contact form, whose
steps are in `CONTACT-FORM-SETUP.md`.

## 4. After going live — search engines

The address stays the same, so no "change of address" is needed.

1. Google Search Console (the property for `inaya.edu.sa`): **Sitemaps** → submit `https://inaya.edu.sa/sitemap.xml`
   (102 URLs, both languages). The old `/wp-sitemap.xml` now redirects to it.
2. URL Inspection → *Request indexing* for `/` and `/en/`.
3. Bing Webmaster Tools: submit the same sitemap.
4. For two weeks, watch the server's 404 log and Search Console's *Pages* report. Old addresses are
   redirected (one 301) or answer *410 Gone* on purpose; send any other frequent 404 to the site build team.

## 5. Rollback

Restore the WordPress backup from step 1 (files + database) into the web root. Nothing else on the server
was changed by this deployment.

## 6. Open items before launch (the colleges)

- Vision and mission text on `/about/` confirmed as final.
- Header navigation behaviour (toggle groups) confirmed.
- Interface microcopy and the page titles/descriptions approved.
- The server is chosen and the web root can be emptied of WordPress.

## 7. Contact

Questions about the package or the redirects go to the site build team (the people who sent this package).
Do not fix a failing check by editing files — report what you see instead.
