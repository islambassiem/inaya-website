# Release notes — inaya-site-2026-12-17-248523b

**Build:** `248523b` (2026-12-17) · **Environment:** production

**Source:** `source/` carries the buildable source — 1623 files, 90.3 MB — with `EDITING-GUIDE.md`
at the package root. **Source check:** passed — `source/` rebuilds `site/` exactly ([dist-diff] 1426 vs 1426 files; 0 differ, 0+0 unpaired).

This package is the complete current website: `site/` is ready to upload, and the three server configurations and the
contact form guide are at the package root. See `DEPLOY.md` for the deployment steps.

## For the hosting team

- **Upload the whole `site/` folder and replace the server configuration** with the one in this package. Do not
  mix files or rules with an earlier package.
- **Addresses.** `/academic-affairs/payment/` redirects to `/academic-affairs/tuition/`, and `/library/` redirects to
  the Medad portal (both languages). The old WordPress finance and library addresses point at the same targets. The
  rules are in the three server configs; nothing extra to set up.
- **Programs address.** `/programs/graduate-programs/` is the graduate hub (both languages, with the three MSc
  pages). The old WordPress graduate addresses redirect to it.
- **One third party.** The security headers allow one frame origin, `https://www.google.com` (the map on
  the contact pages); everything else is served from the site itself.
- **Vhost settings** are described in `DEPLOY.md` section 2.1. Apply them on the server (server banner, TRACE and
  TLS).
- **Check the upload** with `CHECKSUMS.sha256`.

## Still open (the colleges)

- **Before launch:** connect the enquiry form or hide it. `CONTACT-FORM-SETUP.md` explains a free method
  step by step, with the code, and lists other ways.
- The Careers address; the duties of the intellectual awareness unit; all content for the Teaching & Learning
  unit (both show «لا يوجد محتوى متوفر» where content is missing).
- Program coordinators to confirm; photos for MSc CLS, MSc NMT, MSc RT and Common First Year.
- Higher-resolution scans of four AHPGS certificates.
- The launch items in `DEPLOY.md` section 6.
