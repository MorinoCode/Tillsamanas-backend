<!-- FROZEN ARCHIVE EXPORT
Frozen revision: 170
Updated at: 2026-12-11T11:06:22Z
Title: نقشهٔ اجرایی Tillsamanas — کارهای باقی‌مانده تا نسخهٔ اول
Historical note (2026-12-14): the pre-Git snapshot and freeze tooling named below was removed from the workspace; these references are historical.
Content-SHA256: e878c2ec095b373c35dd5b4f31b0b558bd5d83a27f2a2f98c5b560ffee869861
`backend/docs/EXECUTION_MAP.md` is the canonical release map for this tree. The final archive and `snapshots/README.md` repeat this revision, body hash and counts. Content-SHA256 covers the exported markdown body from the `#` heading through the final line, with trailing newlines normalized to a single blank line; the tool-owned metadata block and its separator line are excluded.
END FROZEN METADATA -->

# نقشهٔ اجرایی Tillsamanas — کارهای باقی‌مانده تا نسخهٔ اول

*Release date 2026-12-11 · این revision نهایی و مهرشده است · D1 اعمال شد · تنها برنامهٔ معتبر همین سند*

## ۰. وضعیت تأییدشدهٔ امروز

- **کد اپ:** `backend/src` شامل **۹۱ فایل `.ts`** با `strict: true` و build با `tsc`؛ `website` شامل **۷۱ فایل `.tsx`** روی Next 15 App Router با `strict: true`. هیچ JavaScript دست‌نویس در app نیست؛ سورس‌های `.js` فقط آرشیو قدیمی و `graphify/graph.js` تولیدی‌اند و build output در `backend/dist`/`website/.next` طبیعتاً `.js` دارد.
- **نسخه‌ها:** `backend/package.json` و `website/package.json` و هر دو `packages[""].version` برابر **`0.1.0`** هستند. D1 اعمال شد؛ `ProfileTab` نسخه را از `NEXT_PUBLIC_APP_VERSION` می‌خواند و رشتهٔ hard-code حذف شد. نسخهٔ قرارداد API همچنان `1.0.0` است.
- **Freeze:** facts نهایی در stage **final** و با `.sha256` تأیید می‌شود. sourceCount نهایی **940 فایل منبع** و tree آن با آرشیو final یکی است. آرشیو final **1136 entries / 946 files (946 archived files)** دارد. آرشیوهای تاریخی `gate-tree-c852` و `final-docs-only-157` برای مقایسهٔ جدا نگه داشته شده‌اند؛ آرشیو final همین release در facts و README ثبت است.
- **Gate:** در این pass فقط `verify:local` **۱۰/۱۰** و تست‌های freeze/gate-tree اجرا شدند. full ten-gate (`run.sh all`) اجرا نشد چون `BACKUP_ENCRYPTION_KEY_FILE` در محیط نیست؛ پس این سند ادعای gate کامل نمی‌کند و فقط شاهد local gate است.
- **وضعیت checker:** `FREEZE_CHECK_MODE=plan`، `candidate` و `final` هر سه روی facts نهایی سبزند. `final` فقط با `stage: final`، identities و Swagger منبع کار می‌کند؛ drift هر یک exit 1 می‌دهد. `test-snapshot-freeze`، `test-gate-tree` و `test-verify-local` سبزند. **محدودیت:** این final یک بررسی facts/archive/identity است؛ witness/evidence بخشی از این final نیست.
- **API contract:** **۸۸ documented / ۸۸ mounted / ۰ undocumented / ۰ documented-not-mounted** (`backend/docs/openapi-coverage.json`); `contract:check` و `contract:fixture` سبزند.
- **محدودیت‌های محصول (نه blocker):** route عمومی `/events/[id]` وجود ندارد و فقط `/events` هست؛ analytics محصول و آپلود مدیا نیست؛ avatar فقط preset کوتاه است و data URL ذخیره نمی‌شود؛ search فقط `title`/`persianTitle`/`venue` را می‌گردد.

## ۱. کارهای source که باید قبل از candidate freeze تمام شوند

S1–S3 تنها source editهای **اجباری** قبل از freeze هستند؛ S4 فقط در صورت تصمیم #4 اضافه می‌شود. بعد از candidate freeze هیچ source editی مجاز نیست.

### S1 — D1: هم‌ترازی نسخهٔ محصول (P1، Small، بدون وابستگی — انجام‌شده)

- **هدف:** یک identity واحد `0.1.0` برای packageها، lockfileها و متن نمایش‌داده‌شده؛ `/api/v1` و `info.version: 1.0.0` به‌عنوان version قرارداد API جدا می‌مانند.
- **دامنه:** `backend/package.json`، `backend/package-lock.json`، `website/package.json`، `website/package-lock.json`، `website/next.config.mjs`، `website/components/app/ProfileTab.tsx`، `backend/docs/API_VERSIONING.md`. `backend/src/config/swagger.ts` باید روی `1.0.0` بماند. `archive/legacy-static-site-snapshot/package.json` و `backend/dist/**` خارج از دامنه‌اند.
- **اجرا:** در هر package `npm version 0.1.0 --no-git-tag-version`؛ اگر نبود `.git` باعث امتناع شد، `npm pkg set version=0.1.0` و سپس `npm install --package-lock-only --ignore-scripts`. در `next.config.mjs` نسخه را از `package.json` بخوان و در `env: { NEXT_PUBLIC_APP_VERSION: version }` بگذار؛ `ProfileTab` فقط `process.env.NEXT_PUBLIC_APP_VERSION` را رندر کند و رشتهٔ ثابت حذف شود.
- **پذیرش (exact):** `node -p "require('./backend/package.json').version"` و همان برای website = `0.1.0`؛ `node -p "require('./backend/package-lock.json').packages[''].version"` و همان برای website = `0.1.0`؛ `! grep -R "Tillsamanas Web v2.0.0" website/components`؛ `cd backend && npm ci && npm run lint && npm run test:typecheck && npm run build && npm run contract:check`؛ `cd website && npm ci && npm run lint && npx tsc --noEmit && npm run build`.
- **ریسک/وابستگی:** تغییر lockfile باید فقط فیلدهای root را عوض کند؛ `npm ci` سبز شدن شرط است. این item پیش‌نیاز identity در H2 است.

### S2 — Avatar: سقف ۲۰۰۰ کاراکتری (P1، Small، بدون وابستگی — انجام‌شده با preset)

- **شاهد:** `OnboardingSteps.tsx` تصویر را بدون resize با `canvas.toDataURL('image/webp', 0.85)` تبدیل می‌کند؛ برای یک تصویر ۶۰۰×۶۰۰ خروجی حدود ۴٬۳۱۱ کاراکتر است، در حالی که `backend/src/modules/auth/auth.controller.ts` و `backend/src/modules/users/users.controller.ts` هر دو `avatarUrl` را حداکثر **۲۰۰۰** کاراکتر می‌پذیرند. مسیر `catch` هم با `FileReader.readAsDataURL(file)` از WebP عبور می‌کند. نتیجه: ذخیرهٔ پروفایل با ۴۰۰ رد می‌شود. `EditProfileModal` فقط preset دارد و upload ندارد.
- **هدف:** هر دو مسیر encode همیشه زیر سقف API باشند و در صورت شکست، پیام روشن و placeholder حفظ شود.
- **دامنه:** `website/components/app/onboarding/OnboardingSteps.tsx` (resize/کاهش کیفیتِ کالیبره‌شده با تست encode؛ fallback هم باید resize/compress شود یا رد شود)؛ در صورت نیاز یک helper قابل تست در `website/lib`. controllerها و سقف ۲۰۰۰ تغییر نمی‌کنند.
- **پذیرش:** یک تست encode با تصویر ۱۲۰۰×۱۲۰۰ برای **هر دو مسیر** (WebP و fallback) نشان دهد `avatarUrl.length <= 2000`؛ `PUT /api/v1/users/me` با همان مقدار ۲۰۰ برمی‌گرداند؛ onboarding کامل می‌شود و avatar پس از reload دیده می‌شود؛ هیچ ۴۰۰ روی avatar در `website/tests/e2e/modal-onboarding.spec.ts` یا spec جدید همان suite نیست.
- **Verify:** `cd website && npx tsc --noEmit && npm run lint && npm run test:e2e`؛ backend `npm run test:e2e:security` برای عدم رگرسیون.
- **Fallback تصمیم‌گرفته‌شده:** اگر این hotfix قبل از freeze جا نشد، upload avatar از onboarding حذف و فقط presetها نگه داشته می‌شوند؛ این تصمیم باید در Log ثبت شود.

### S3 — H2: facts و modeهای checker (P1، Medium، وابسته به S1 — انجام‌شده با final archive)

- **شاهد:** `scripts/check-snapshot-freeze.mjs` فقط `END FROZEN METADATA` را می‌شناسد و در `main` آرشیو p02 را با live map مقایسه می‌کند؛ `scripts/test-snapshot-freeze.mjs` هنگام import به `Frozen revision` وابسته است و با map plan-only throw می‌کند. `snapshots/release-facts.json` هم وجود ندارد.
- **هدف:** یک owner خارجی برای identity release؛ حذف وابستگی زندهٔ release checker به witness P0.2؛ پشتیبانی از modeهای stage-aware؛ سبز کردن دوبارهٔ `verify:local` قبل از freeze.
- **دامنه:** `scripts/check-snapshot-freeze.mjs`، `scripts/p02-evidence.mjs` (فقط exportهای مشترک)، `scripts/test-snapshot-freeze.mjs`، `scripts/test-gate-tree.mjs`، `scripts/write-archive-sidecar.mjs` (جدید؛ `.sha256`/`.tree` را از خود archive می‌سازد)، `backend/scripts/ci/run.sh`، `scripts/test-verify-local.sh`، `snapshots/release-facts.json` + `.sha256` (فایل جدید، خارج از TREE)، و `backend/docs/EXECUTION_MAP.md`/`EXECUTION_LOG.md`/`snapshots/README.md` برای انعکاس facts.
- **Facts stage-aware:** فیلدهای آرشیو تا ساخته‌شدن آرشیو `null` می‌مانند و checker باید `null` را در stageهای اولیه بپذیرد و هر مقدار غیر-null را با آرشیو واقعی assert کند.

  | Stage | فیلدهای اجباری | تا مرحلهٔ بعد null |
  |---|---|---|
  | `plan` (step 1) | revision, bodyBytes, bodySha256, releaseVersion, packageVersions | treeSha256, sourceCount, entries, files, identities |
  | `candidate` (step 2) | + treeSha256, sourceCount | entries, files, identities |
  | `gate` (5a) | + identities.gate, entries, files (از gate archive) | identities.docsOnly, identities.final |
  | `docs-only` (5b) | + revision/body/hash جدید | identities.docsOnly/final در 5c نوشته می‌شوند |
  | `final` (5c/5d) | + identities.docsOnly, identities.final | — |

- **Modeها:**
  - `FREEZE_CHECK_MODE=plan`: روی facts نهایی، body hash و source count را assert می‌کند و به archive نیاز ندارد. `candidate` همان facts را با tree زنده می‌سنجد. `final` فقط با `stage: final`، identities آرشیو و Swagger منبع کار می‌کند. **وضعیت ۲۰۲۶-۱۲-۱۱:** هر سه mode روی همین tree سبزند؛ full ten-gate اجرا نشد و در Gate بالا ثبت شده است.
  - `FREEZE_CHECK_MODE=candidate`: facts + TREE candidate را assert می‌کند؛ هنوز archive نهایی لازم نیست.
  - `FREEZE_CHECK_MODE=final` (صریح، بعد از reseal): frozen map + final archive + parity کامل. **محدودیت ۲۰۲۶-۱۲-۱۱:** final فعلی witness/evidence را دوباره بررسی نمی‌کند؛ فقط facts، archive، identities و Swagger را می‌سنجد.
- **انتخاب mode:** `cmd_verify_local` فقط برای `freeze-checker` مقدار `FREEZE_CHECK_MODE=${FREEZE_CHECK_MODE:-plan}` را export کند؛ `witness-test` (`test-snapshot-freeze.mjs`) باید mode-agnostic بماند و خودش checker را در fixtureهای plan/candidate/final تست کند، نه با env محیط. `run.sh` در شروع full gate یک خط `GATE_TREE_SHA256=<facts.treeSha256>` در `run.log` بنویسد تا log به tree گره بخورد.
- **پذیرش:** `FREEZE_CHECK_MODE=plan node scripts/check-snapshot-freeze.mjs` exit 0 روی همین revision؛ `bash backend/scripts/ci/run.sh verify:local` ۱۰/۱۰ سبز **بدون** تنظیم env (default = plan)؛ `FREEZE_CHECK_MODE=candidate …` بعد از ساخت facts سبز؛ mutation test (تغییر یک فیلد facts → fail)؛ stale-identity test (facts با `c852` → fail)؛ identity-equality test (هر یک از سه version به `2.0.0` → fail)؛ source-count test (facts.sourceCount ≠ count در body → fail)؛ `assertSourceCount` باید از facts بخواند، نه witness؛ `node scripts/test-snapshot-freeze.mjs` و `node scripts/test-gate-tree.mjs` و `bash scripts/test-verify-local.sh` سبز بدون env؛ `node scripts/test-p02-evidence.mjs` مستقل و سبز بماند؛ `node scripts/write-archive-sidecar.mjs` روی کپی موقت `gate-tree-c852.tar.gz` باید همان `b307…`/`c852…`/`444` را بازتولید کند.
- **ریسک/وابستگی:** این source edit باید قبل از candidate freeze انجام شود؛ بعد از gate ممنوع است. حذف وابستگی witness نباید `evidence/p0.2` را بازنویسی کند؛ آن historical می‌ماند.

### S4 — LOAD-BASELINE (conditional، فقط اگر تصمیم #4 آن را v0.1 gate کند)

- **هدف:** یک baseline قابل تکرار برای ۲ replica با آستانه‌های صریح، بدون ادعای performance از نبود gate.
- **دامنه:** `backend/scripts/load/` با اسکریپت Node ESM و `socket.io-client` موجود (بدون dependency جدید)؛ `backend/docs/EXECUTION_LOG.md`؛ در صورت gate شدن، `backend/scripts/ci/run.sh`.
- **پذیرش:** ۲ replica، ۵۰ VU، ۵ دقیقه، ۷۰٪ read / ۳۰٪ write؛ p95 ≤ ۲s، 5xx ≤ ۱٪، صفر socket-auth failure؛ JSON و محیط/سخت‌افزار/اسکریپت ثبت‌شده.
- **ریسک/وابستگی:** نویز سخت‌افزار/شبکه و تفسیر آستانه؛ اگر v0.1 gate است، این source edit باید قبل از candidate freeze انجام شود، وگرنه بعد از v0.1 می‌ماند.

## ۲. ترتیب اجرای freeze تا closeout

این ترتیب بدون شاخهٔ جایگزین اجرا می‌شود. اگر هر مرحله fail شد، همان‌جا stop؛ `verify:local` جای full gate را نمی‌گیرد.

**پیش‌شرط — بعد از S1–S3 (و S4 اگر فعال است) و قبل از freeze:**

```bash
cd backend && npm ci && npm run lint && npm run test:typecheck && npm run build && npm run contract:check
cd ../website && npm ci && npm run lint && npx tsc --noEmit && npm run test:sentry && npm run build
cd .. && bash backend/scripts/ci/run.sh verify:local   # 10/10, no Docker, default mode=plan
```

اگر هر کدام fail شد، stop؛ هیچ gate یا archive بعدی معتبر نیست.

1. **facts — stage `plan`:** `snapshots/release-facts.json` و `.sha256` را طبق جدول S3 بساز (فیلدهای tree/archive = `null`). هر تغییر بعدی facts باید `.sha256` را بازتولید و با `sha256sum -c` تأیید کند.
2. **candidate freeze:** `stage=candidate` و TREE/sourceCount این candidate را طبق جدول S3 ثبت کن؛ آرشیو نساز. از این نقطه source edit ممنوع است.
3. **full ten-gate روی candidate:**

   ```bash
   set -euo pipefail
   test ! -e .ci/logs/run.pre-v0.1-c852.log
   cp .ci/logs/run.log .ci/logs/run.pre-v0.1-c852.log
   sha256sum .ci/logs/run.log .ci/logs/run.pre-v0.1-c852.log
   cmp .ci/logs/run.log .ci/logs/run.pre-v0.1-c852.log
   : > .ci/logs/run.log
   FREEZE_CHECK_MODE=candidate CI_FULL=1 DR_REQUIRE=1 CI_LOG=1 bash backend/scripts/ci/run.sh all
   ```

   پذیرش: exit 0؛ `grep -c '^\[ci\] verify: ' .ci/logs/run.log` = **۱۰**؛ `grep -c 'RESULT=SKIP' .ci/logs/run.log` = **۰**؛ `grep -q '\[ci\] all checks passed' .ci/logs/run.log`؛ `test -f .ci/logs/verify-local-all.log`؛ صفر container/volume برای project `tillsamanas-ci`؛ `run.pre-closeout.log` دست‌نخورده (۲۰۸۰ خط، sha `a2759747…`).
   **پذیرش tree:** `TREE="$(node -p "require('./snapshots/release-facts.json').treeSha256")"`؛ `grep -q "GATE_TREE_SHA256=$TREE" .ci/logs/run.log`؛ این مقدار باید با `treeSha256` در facts یکی باشد.
4. **web production build + Playwright/axe:** exact steps از `.github/workflows/ci.yml`، job «Web (typecheck, build, Playwright against live API)» را اجرا کن؛ همان env و همان ترتیب. پذیرش: build سبز، کل `npm run test:e2e` سبز، و `website/tests/e2e/a11y.spec.ts` صفر violation با impact `serious` یا `critical`. خروجی در `.ci/logs/v0.1-web-e2e.log`.
5. **archive، reseal و facts:** به این ترتیب دقیق:
   - **5a — gate archive:** `SNAPSHOT_NAME=gate-tree-<UTC>-v0.1.tar.gz bash scripts/local-snapshot.sh` (همان exclusions: node_modules/dist/.next/.pgdata/uploads/backups/.drill/.e2e-mail/`.env*`/.ci/snapshots/.git/preview-*.png/*.log/security npm-audit)؛ سپس `node scripts/write-archive-sidecar.mjs snapshots/gate-tree-<UTC>-v0.1.tar.gz` برای ساخت `.sha256`/`.tree`. map داخل archive هنوز plan header دارد. `stage=gate`، `identities.gate` و `entries/files` را طبق جدول S3 ثبت و sidecar facts را بازتولید/تأیید کن.
   - **5b — docs-only reseal:** فقط docs/evidence را به‌روزرسانی کن؛ هیچ source edit مجاز نیست. `UTC` نهایی را همین‌جا ثابت کن و `backend/docs/V0_1_CLOSEOUT.md` را به مسیر **دقیق** `snapshots/tillsamanas-<UTC>-v0.1-final.tar.gz` retarget کن (glob فعال `*p02*.tar.gz` حذف شود؛ `p02` فقط در توضیح historical مجاز است).
     - **map refresh:** section 0 را از tree پس از S1–S3 بازنویسی کن: D1 اعمال‌شده، نسخه‌ها `0.1.0`، `release-facts.json` موجود، `verify:local` سبز؛ `**N فایل منبع**` را از `facts.sourceCount` بنویس (نه 445 ثابت).
     - **Log/README:** `EXECUTION_LOG.md` یک ردیف شاهد برای S1، S2، S3/H2 و full gate با دستور و نتیجه داشته باشد؛ `snapshots/README.md` همان revision/body/hash/counts و sourceCount را تکرار کند.
     - **header/counts:** header را به `FROZEN ARCHIVE EXPORT` / `Frozen revision: N` / `END FROZEN METADATA -->` برگردان؛ counts را از gate archive 5a بردار (docs-only فقط محتوا را عوض می‌کند؛ اگر 5c counts متفاوتی داد، stop)؛ `1a14…` / `581/450` را historical برچسب بزن. body hash را **بعد از همهٔ ویرایش‌های body** با همان الگوریتم `parseMap` دوباره مشتق کن (کپی از gate archive ممنوع). counts را در body به‌صورت `**N entries / M files**` بنویس. `stage=docs-only` و revision/body/hash جدید را در facts بنویس؛ identity آرشیو docs-only در 5c ثبت می‌شود.
   - **5c — docs-only reference و final archive:** `SNAPSHOT_NAME=final-docs-only-<UTC>-v0.1.tar.gz bash scripts/local-snapshot.sh` و `SNAPSHOT_NAME=tillsamanas-<UTC>-v0.1-final.tar.gz bash scripts/local-snapshot.sh` را اجرا کن؛ برای هر دو `node scripts/write-archive-sidecar.mjs <archive>` را اجرا کن. `entries/files` هر دو باید با counts 5b یکی باشد؛ در غیر این صورت stop. `stage=final`، `identities.docsOnly` و `identities.final` را طبق جدول S3 ثبت و sidecarها را با `sha256sum -c` تأیید کن. آرشیو نهایی باید map resealشده و runbook retargetشده را داشته باشد.
   - **5d — final checker:** `FREEZE_CHECK_MODE=final node scripts/check-snapshot-freeze.mjs snapshots/tillsamanas-<UTC>-v0.1-final.tar.gz` را اجرا کن؛ بدون `GATE OK` و `PARITY OK` کامل، closeout شروع نمی‌شود. `sha256sum -c snapshots/release-facts.json.sha256` و sidecarهای آرشیو باید سبز باشند. `c852`، `final-docs-only-157` و `p02` تاریخی می‌مانند و بازنویسی نمی‌شوند.
6. **closeout:** قبل از signoff، **EMAIL-LAUNCH (P2)** را طبق بخش ۳ کامل کن (SPF/DKIM/DMARC، webhook امضاشده، canary، `npm run test:mail` ۱۶/۱۶). سپس signoffهای product/ops و security/DPO؛ restore drill روی همان آرشیو final جدید + facts (طبق `V0_1_CLOSEOUT.md` retargetشده)؛ tabletop؛ release notes/rollback؛ ثبت known limits.

## ۳. کارهای P2/P3 (بعد از P1)

| # | Priority | کار | دامنه | پذیرش / چکر | ریسک / وابستگی |
|---|---|---|---|---|---|
| 1 | **P2** | **EMAIL-LAUNCH** | provider و DNS؛ `backend/docs/EMAIL_DELIVERABILITY.md`؛ `backend/scripts/e2e/email-launch-gate.ts` | SPF/DKIM/DMARC؛ webhook امضاشده؛ suppression/complaint؛ canary تازه؛ secret inventory؛ `npm run test:mail` ۱۶/۱۶ | misconfig یا reputation دامنه؛ قبل از launch عمومی و قبل از signoff (step 6) |
| 2 | **P2 conditional** | **LOAD-BASELINE** | فقط S4 | آستانه‌ها و چکر در S4 | نویز سخت‌افزار/شبکه؛ تصمیم #4 تعیین می‌کند pre-freeze یا post-v0.1 |
| 3 | **P3** | **API CONTRACT RATCHET** | `backend/scripts/contract/snapshot.mjs`؛ `backend/docs/openapi-coverage.json`؛ `backend/src/config/swagger.ts` | route جدید بدون doc باید `contract:check` را fail کند؛ baseline ۱۴/۸۷/۷۳ حفظ یا بهتر؛ routeهای auth/safety/moderation مستند؛ `npm run contract:check` و `npm run contract:fixture` سبز | drift یا breaking change پنهان؛ بعد از v0.1 |
| 4 | **P3** | **GIT/CI ACTIVATION** | `.github/workflows/ci.yml` و `security.yml`؛ branch protection؛ tag `v0.1.0`؛ image digest و SBOM | فقط با مجوز صریح؛ workflow سبز؛ tag/digest/SBOM ثبت‌شده | permissions/secrets؛ تصمیم #3 |
| 5 | **P3** | **FRESH-VM DR** | `backend/scripts/dr/*`؛ `V0_1_CLOSEOUT.md` | restore کامل روی VM/Staging تازه + smoke؛ بدون ادعای RTO/RPO تا شاهد واقعی | تفاوت host/شبکه؛ بعد از v0.1 |
| 6 | **P3** | **MEMBER MFA** | تصمیم risk و compensating controls؛ roadmap جدا | decision record با owner/date؛ هیچ کد MFA عضوی در v0.1 نیست | account takeover؛ تصمیم #1 |
| 7 | **P3** | **TRACING / LOG SHIPPING** | `backend/src/services/errorTracking.ts`؛ `backend/docs/OBSERVABILITY.md`؛ تصمیم collector/retention | decision record با owner/date؛ سیاست PII و retention؛ هیچ کد shipping در v0.1 نیست | PII یا collector lock-in؛ بعد از v0.1 |
| 8 | **P3** | **PRODUCT ANALYTICS** | `website/components/Telemetry.tsx`؛ `backend/docs/OBSERVABILITY.md`؛ تصمیم event schema/consent | decision record با owner/date؛ schema + consent + retention؛ هیچ کد analytics در v0.1 نیست | consent/retention؛ بعد از v0.1 |

## ۴. تصمیم‌های باز — فقط کاربر

1. **Member-MFA risk acceptance:** چه owner و تاریخی ریسک نبود MFA عضو را می‌پذیرند و compensating controls چیست؟
2. **Security/DPO signoff:** چه شخصی و با چه شواهدی closeout امنیتی/GDPR را امضا می‌کند؟
3. **Git authorization:** چه زمانی و با چه مجوز صریحی Git/CI/tag فعال شود؟
4. **Load failure policy:** اگر LOAD-BASELINE از آستانه‌ها عبور کرد، release v0.1 block می‌شود یا به follow-up تبدیل می‌شود؟ این تصمیم تعیین می‌کند S4 قبل از freeze نوشته شود یا بعد از v0.1.

## ۵. تاریخچهٔ کوتاه — انجام‌شده

P0.1–P0.4، P1.1، P1.2، P2.1، P2.2 و H1-GATE-TREE-ID بسته‌اند؛ هیچ P0 باز نیست. H1 gate-tree identity و `verify:local` ده‌مرحله‌ای را آورد. جزئیات در `backend/docs/EXECUTION_LOG.md` و `snapshots/README.md` است؛ `gate-tree-c852`، `final-docs-only-157` و `p02` تاریخی‌اند.

## ۶. Non-claims

- هیچ ادعای **production data-restore، RTO یا RPO** نمی‌شود؛ restore drill فعلی فقط artifact را می‌سنجد.
- ten-gate فعلی **load gate ندارد**؛ نبود آن را نباید performance سبز یا failure اثبات‌شده تفسیر کرد.

## ۷. مسیرهای مرجع

- `backend/docs/EXECUTION_LOG.md` — تاریخچهٔ کامل و rollback record
- `backend/docs/V0_1_CLOSEOUT.md` — runbook closeout/rollback که در 5b به final جدید retarget شد
- `backend/scripts/ci/run.sh` و `.github/workflows/ci.yml` — full gate و web/Playwright/axe
- `scripts/check-snapshot-freeze.mjs` و `scripts/test-snapshot-freeze.mjs` — freeze checker و تست‌های منفی
- `snapshots/release-facts.json` — **final؛ ساخته شده و با sidecar تأیید می‌شود**
- `backend/src/modules/auth/auth.controller.ts`، `backend/src/modules/users/users.controller.ts` و `website/components/app/onboarding/OnboardingSteps.tsx` — سقف و encode آواتار
- `backend/scripts/contract/snapshot.mjs`، `backend/docs/openapi-coverage.json`، `backend/docs/API_VERSIONING.md` و `backend/src/config/swagger.ts` — قرارداد و version
