---
spec_id: SPEC-180
title: Infrastructure and Deployment Specification
version: 2.12.1
status: provisional
depends_on:
  - SPEC-000
  - SPEC-010
  - SPEC-100
  - SPEC-110
  - SPEC-120
  - SPEC-140
  - SPEC-150
  - SPEC-160
  - SPEC-170
related_specs:
  - SPEC-060
  - SPEC-070
  - SPEC-080
  - SPEC-090
  - SPEC-130
  - SPEC-190
  - SPEC-200
---

# 180 Infrastructure / Deployment

## 1. 目的

本書は、**off r39'x in 大阪らへん2027** Webシステムの完成形におけるInfrastructure Architecture、Environment Topology、Hosting、Runtime Process、Secret / Cryptographic Key Placement、Database Connection / Migration、Deployment / Rollback、Readiness / Liveness、Scheduled Worker / Reconciliation、Observability Infrastructure Wiring、Audit Infrastructure Access、Retention Purge、Backup / Restore、Production Access、および `SPEC-170` Test Gateとの接続を定義する。

本書は **Infrastructure Architecture / Environment / Hosting / Deployment / Runtime Process / Secret Placement / Migration Execution / Scheduler Wiring / Health Check / Rollback / Observability Infrastructure Wiring / Infrastructure Access BoundaryのCanonical Owner** である。

本書は、上流Canonical Ownerが定義したDomain State、Business Rule、API Route、Database Schema、Security Control、Reliability timeout / retry / reconciliation cadence、Observability event / metric / alert / retention、Test Case ContractをInfrastructure都合で変更しない。

特に次を禁止する。

- Browser / React SPAからBusiness Databaseを直接更新する経路を作る。
- Railway WorkerやCloudflare Pages Functionを別System of Recordとして扱う。
- Provider Result Unknownをdeployment都合で成功または失敗へ確定する。
- migration failure時に旧constraintをapplication-only checkへ置換して続行する。
- `UCR-130-001〜004/006`、`UCR-150-001〜002`、`UCR-170-001` のcanonical operation familyを、Hono API以外の経路や未定義runtime subsystemへ配置する。
- Production Secret / Production Business Data / Production QR protected material / Production Session materialをdevelopment / testへ複製する。
- external ProviderのSLA、復旧時間、backup retention等を本システムの保証値として捏造する。

本書はMVP、Step1、Step2、初期リリース等でInfrastructure要件を分断しない。長期運用される完成システムを対象とする。

---

## 2. Canonical Scope

本書は少なくとも次をCanonicalに所有する。

- `production` / `staging` / `development` / `test` のEnvironment Model
- Cloudflare Pages / Railway / Neon / Stripe / ZeptoMailのEnvironment別接続
- DNS / Domain / HTTPS境界
- Railway persistent service / worker / maintenance job topology
- Hono API / Email Worker / Reconciliation Worker runtime
- Secret store、Secret reader、rotation deployment
- QR key bundle / `OBS_CORRELATION_HMAC_KEY` placement
- PostgreSQL major version compatibility、connection、pool sizing、TLS、DB principal
- migration execution、schema readiness、expand / contract deployment
- build artifact identity、release manifest、deployment order
- readiness / liveness / startup validation
- graceful shutdown / in-flight operation termination boundary
- rollback、failed migration、failed worker deployment handling
- scheduled reconciliation / recovery execution wiring
- observability backend / dashboard / alert delivery wiring
- Audit read / purge / temporary export infrastructure access
- independent alert-delivery health path
- backup / restore / restore rehearsal / post-restore reconciliation
- Production infrastructure access / break-glass
- `SPEC-170` Test groupとPR / merge / staging / Production / nightly gateの接続

本書は次をCanonicalには再定義しない。

- API request / response / Operation ID: `SPEC-110`
- Notification Domain / Email Job lifecycle: `SPEC-120`
- Database table / column / business constraint: `SPEC-100` および限定委譲された `SPEC-160`
- Security Control値: `SPEC-140`
- retry / timeout / reconciliation cadence / Recovery Runbook: `SPEC-150`
- log / metric / dashboard / alert rule / retention semantic: `SPEC-160`
- Test Case / coverage / runner retry / quarantine: `SPEC-170`

---

## 3. 依存仕様と採用理由

| Spec | Infrastructureへ入力するCanonical Contract | 本書でwireする対象 |
|---|---|---|
| `SPEC-000` | Canonical Owner、`depends_on`、UCR、未決定事項の決定規則 | 本書の責務境界、UCR status handling、次仕様生成 |
| `SPEC-010` | Cloudflare Pages / Railway / Neon / Stripe / ZeptoMail System Boundary、System of Record、`INV-010-01〜10` | Hosting topology、Business mutation経路、failure isolation |
| `SPEC-100` | `app` schema、`pgcrypto`、`btree_gist`、migration / constraint / lock / history rule | PostgreSQL 17、extension readiness、DB principal、migration order |
| `SPEC-110` | Hono API、`/api/v1`、全canonical `API-*` Operation ID、Stripe webhook、Runtime Validation | Railway API exposure、Admin API route exposure、operation-ID registry / log / metric wiring、webhook DNS、health pathとの分離 |
| `SPEC-120` | Email Worker、ZeptoMail webhook、required config、worker HTTP endpoint禁止 | Email Worker service、ZeptoMail credentials / Agent、worker execution |
| `SPEC-140` | environment separation、DB least privilege、TLS、Secret / QR key rotation、Fail Closed | Secret store、reader matrix、TLS verify-full、startup failure |
| `SPEC-150` | failure domain、timeout / retry、worker cadence、reconciliation matrix、recovery | persistent worker scheduler、graceful shutdown、missed-run detection |
| `SPEC-160` | log / metric / dashboard / alert / Audit / retention、`OBS-ALT-037` | Better Stack wiring、Healthchecks.io independent path、Audit access/purge |
| `SPEC-170` | G1〜G10、Critical Test retry=0、Critical quarantine禁止、Provider Smoke | CI/CD gate、staging evidence、Production promotion policy |

`SPEC-060`, `SPEC-070`, `SPEC-080`, `SPEC-090`, `SPEC-130` はInfrastructureが直接再定義する対象ではなく、上記Canonical Ownerから到達する関連仕様とする。

### 3.1 Canonical operation familyの扱い

`UCR-130-001` / `002` / `003` / `004` / `006`、`UCR-150-001` / `UCR-150-002`、`UCR-170-001` が要求したCapability / API / Recovery command / Operation IDはCanonical化済みであり、既存のRailway / Hono / Observability topologyへ配置する。`UCR-130-005`（Operational query index）のみ `DEFERRED_NONBLOCKING` として、speculative indexをInfrastructure dependencyにしない。

- Canonical Admin API operation（Entry / Karaoke sales management、Admin / Staff Goods Handoff、authoritative read / filter、`API-ADM-REC-003〜007`）は、`SPEC-110` のroute contractを変更せず、既存Hono API serviceのrouteとしてのみ露出する。Browser / React SPAからBusiness Databaseへ直接到達する別経路、専用endpoint、別workerを追加しない。
- 全canonical Operation IDは `SPEC-110` ownerとし、deployment registry / Application Log / Metric / Dashboard / Audit Eventは `SPEC-160` の `operation_id` / `operation_execution_id` / `request_id` correlation contractへwiringする。Operation IDを推測追加しない。
- `API-ADM-REC-003〜007` は `SPEC-110 §48.5` のoperation-specific routeとして保護された既存Hono API runtimeで実行し（worker-executed commandではない）、新runtime subsystem / worker / Secret / Key / provider domainを追加せず、APIからworkerへの新しい同期経路も追加しない。Provider credential要件はoperation別である。`API-ADM-REC-003〜005` は既存Stripe provider authority / credentialを既存どおり使用し、`API-ADM-REC-006`（受信済みのverified webhook receiptだけで判定する。`SPEC-120` §28.3、G-d10。利用者の決定、2026-12-21）と `API-ADM-REC-007` はprovider credentialを要求しない。既存Secret storeだけを使用し、必要なprovider / secret readinessが不足する場合は該当commandをdeploy gateでblockedとする。
- 詳細なwiring / smoke適用は §56.1 と §75 に定義する。

---

## 4. Canonical Terms

| Term | 意味 |
|---|---|
| Canonical Environment | `production`, `staging`, `development`, `test` の4環境 |
| Railway environment | 1つのRailway projectの中のenvironment。Canonical Environmentとの対応は§14 |
| Deployment | 1つのsource commit / artifactを特定Environmentへ配置した実行単位 |
| Release Ref | source commit SHAを基礎とするimmutable release identifier |
| Artifact Manifest | commit、lockfile hash、migration hash、runtime、OCI digest、Cloudflare Pages deployment ID等を束ねるmanifest |
| Runtime Identity | 実行中serviceがDB / Providerへ接続するmachine principal |
| Migration Identity | DDL / extension / grantを実行する専用principal |
| Incident Read Identity | incident調査専用read-only DB principal |
| Audit Read Identity | `app.audit_events`専用read-only principal |
| Audit Purge Identity | retention期限を過ぎたAudit rowだけをpurgeする専用principal |
| Emergency Recovery Identity | `SPEC-150` が許可するout-of-band recoveryだけに使用するbreak-glass identity |
| Persistent Worker | Railway上で常時稼働し、sub-5-minute cadenceを内部schedulerで実行するprocess |
| Scheduler Tick | workerがdue taskを評価する15秒のinternal tick |
| Production-class Recovery Quarantine | Production dataを扱えるが通常Web/API/Providerから切断された一時復旧環境。Canonical `test` ではない |
| Primary Observability Backend | Better Stack Telemetry |
| Independent Alert Health Backend | Healthchecks.io |
| Backup Archive | Cloudflare R2上のProduction-class encrypted logical backup bucket |

---

## 5. Rule ID体系

| Prefix | Category |
|---|---|
| `INF-ARC-*` | Infrastructure Architecture |
| `INF-ENV-*` | Environment |
| `INF-VCL-*` | Cloudflare Pages |
| `INF-RWY-*` | Railway |
| `INF-RLS-*` | Rate limit store |
| `INF-SEED-*` | Initial data seeding |
| `INF-DB-*` | Neon PostgreSQL / migration |
| `INF-AUTH-*` | Neon Auth infrastructure |
| `INF-SEC-*` | Secret / key / infrastructure access |
| `INF-PRV-*` | Stripe / ZeptoMail wiring |
| `INF-WRK-*` | Worker / scheduler / recovery execution |
| `INF-DEP-*` | Build / deployment |
| `INF-RBK-*` | Rollback |
| `INF-HLT-*` | Health / readiness |
| `INF-OBS-*` | Observability backend |
| `INF-AUD-*` | Audit infrastructure |
| `INF-BKP-*` | Backup / restore |
| `INF-TST-*` | Test / deployment gate |

同一Rule IDを別意味へ再利用してはならない。

---

# Part I — Infrastructure Architecture

## 6. Infrastructure Objective

**INF-ARC-001:** Availabilityより `INV-010-01〜10`、financial / entitlement / authorization / check-in / audit integrityを優先する。Infrastructure障害時にSecurity / DB constraint / Provider authorityを迂回してサービス継続しない。

**INF-ARC-002:** Business mutation pathは次のままとする。

```text
Browser
  (Cloudflare Pagesの静的React SPAを実行)
  -> Hono API / Railway
  -> Neon PostgreSQL
```

Neon Auth、Stripe、ZeptoMailの例外経路は上流どおり維持する。

**INF-ARC-003:** Infrastructure support component、observability backend、backup archive、CI/CDはBusiness DatabaseのSystem of Recordにならない。

**INF-ARC-004:** API、Email Worker、Reconciliation Workerは独立Railway serviceとし、process crash / deploy / scale / secret scopeを相互分離する。

## 7. Logical topology

```mermaid
flowchart LR
  B[Browser]
  V[Cloudflare Pages React SPA]
  A[Railway Hono API]
  EW[Railway Email Worker]
  RW[Railway Reconciliation Worker]
  DB[(Neon PostgreSQL)]
  RL[(Railway Redis rate limit)]
  AU[Neon Auth]
  ST[Stripe]
  RS[ZeptoMail]
  BS[Better Stack Telemetry]
  HC[Healthchecks.io]
  R2[Cloudflare R2 Backup Archive]

  B -->|HTTPS| V
  B -->|業務 HTTPS + Bearer JWT / 認証 Cookie| A
  A --> DB
  A --> RL
  EW --> DB
  RW --> DB
  A <-->|認証中継| AU
  A <--> ST
  RW <--> ST
  EW --> RS
  AU -->|Auth SMTP| RS
  RW --> RS
  ST -->|signed webhook| A
  RS -->|signed webhook| A
  A --> BS
  EW --> BS
  RW --> BS
  BS --> HC
  DB -. logical backup .-> R2
```

Better Stack、Healthchecks.io、Cloudflare R2、およびrate limit用Railway Redisはsupporting infrastructureであり、`SPEC-010` のBusiness System Boundary / System of Recordを変更しない。

---

# Part II — Environment Model

## 8. Canonical Environment

Canonical Environmentはexactに次の4つとする。

```text
production
staging
development
test
```

**INF-ENV-001:** Environment名をapplication config、log field、metric label、deployment manifest、database application_nameでexactに一致させる。

**INF-ENV-002:** Cloudflare Pages / Railway / Neon / Stripe / ZeptoMail（Agent） / Better Stack / DB credential / QR key / correlation keyをEnvironment間共有しない。Railwayは1つのprojectの中でCanonical Environmentごとに別のRailway environmentを使い（§14。`test` はRailway environmentを置かない間はCIのephemeral services）、environment、その中のservice、variable（Sealed Variablesを含む）、private network、deployment、project tokenをEnvironment間で共有しない。Railway Shared Variablesは定義したenvironmentの中だけで使い、別のenvironmentのshared variableを参照・コピーしない（`INF-RWY-006`）。

### 8.1 Environment topology

| Environment | Cloudflare Pages | Railway | Neon | Stripe | ZeptoMail | Observability | Intended use |
|---|---|---|---|---|---|---|---|
| `production` | dedicated project | dedicated environment（§14） | dedicated project | dedicated live account boundary | dedicated Agent / sending identity | dedicated Production sources | real users / real money |
| `staging` | dedicated project | dedicated environment（§14） | dedicated project | dedicated test-mode account boundary | dedicated nonprod Agent / sender | staging sources | pre-release verification |
| `development` | dedicated Cloudflare Pages project + local dev | dedicated environment for shared dev integration（§14） | dedicated project | dedicated test-mode account boundary | dedicated dev Agent / sink | dev sources | developer integration |
| `test` | dedicated project used only when deployed E2E is required | ephemeral CI services。deployed E2Eが必要な場合だけdedicated environment（§14） | ephemeral PostgreSQL 17 or dedicated Neon test project where Provider contract requires | dedicated test-mode account boundary | dedicated test Agent / sink | test sources | automated test |

Railwayの列のenvironmentは、1つのRailway projectの中のenvironmentを指す（§14）。ZeptoMailの列のAgentはMail Agentであり、Send Mail token・SMTP password・Webhook Authentication KeyがAgent単位で分かれる（§31。Agentの数と名前は `SPEC-120` `OPEN-MAIL-8`）。各EnvironmentのAgentは、Business Notification用とNeon AuthのSMTP用（§18.1）に分ける（`SPEC-120` `EML-RSD-003`）。Cloudflare Pages / Neonの列のprojectは、Environment別のprojectのままとする。

**INF-ENV-003:** Cloudflare Pages native Preview deploymentは第5のCanonical Environmentではない。PR Previewは `development` data classificationとして扱い、Production / staging Secretを受け取らない。

Production project内の公開前artifact検査用previewも非本番Data / Sessionのみとする。Production API / Authへの通信は検査harnessで遮断する。静的artifactの公開設定値とupload用CI credentialは区別し、CI credentialをpreviewへ配布しない。Production project / branchからDB / Authのpreview branchを生成しない。

**INF-ENV-004:** Production Business Data、Production Secret、Production QR protected material、Production Session materialを`development` / `test`へ複製しない。

**INF-ENV-005:** `staging` にProduction SecretまたはProduction Provider credentialを配置しない。StagingはProduction-like configurationであってProduction authorityではない。

## 9. Environment identity validation

全server processは起動時に次を照合する。

```text
APP_ENV
EXPECTED_NEON_PROJECT_ID
EXPECTED_NEON_BRANCH_ID
EXPECTED_NEON_DATABASE_NAME
EXPECTED_STRIPE_MODE
EXPECTED_ZEPTOMAIL_MAILAGENT_KEY
EXPECTED_OBSERVABILITY_ENV
EXPECTED_DATABASE_ENV_MARKER
```

`EXPECTED_DATABASE_ENV_MARKER` はBusiness tableを増やさず、deployment-managed database settingまたはconnection target metadataで確認する。

`EXPECTED_ZEPTOMAIL_MAILAGENT_KEY` はAPI serviceだけが持つ。起動時は値が存在することを確かめ、Webhook受信時に署名検証済みpayloadの `mailagent_key` と照合する（`SPEC-120` `EML-WHK-002`、`SPEC-140` `SEC-EML-019`）。

**INF-ENV-006:** `APP_ENV=production` でtest-mode Stripe、nonproduction Neon project、nonproduction QR keyring、nonproduction observability tokenのいずれかが検出された場合、processはReadyにならない。

---

# Part III — Domain / DNS / HTTPS

## 10. Domain boundary

External actual domain nameはproject-ownerが所有する外部事実であるため本書で捏造しない。Infrastructure contractとして次のlogical originを必須設定とする。

```text
PUBLIC_WEB_ORIGIN
PUBLIC_API_ORIGIN
STAGING_WEB_ORIGIN
STAGING_API_ORIGIN
PUBLIC_AUTH_ORIGIN
STAGING_AUTH_ORIGIN
```

**INF-VCL-001:** Production Web custom domainはCloudflare Pages Production projectだけへ向ける。

**INF-RWY-001:** Production API custom domainはRailway production environment（§14）の `api` serviceだけへ向ける。

WebとAPI / Auth proxyは同じ親ドメイン配下のHTTPS originとする。Auth proxy originはAPI originと同一とし `/auth/*` を使用する。実domainを捏造せず、環境のexact origin設定とする。Pages / Railwayの標準domainが別siteである構成をProductionの認証経路にしない。

**INF-ENV-007:** wildcard DNS recordでdevelopment / staging deploymentをProduction hostname配下へ自動公開しない。

## 11. HTTPS / certificate

- Production Web / APIはHTTPS only。
- TLS terminationはCloudflare Pages / Railway managed certificateを使用してよい。
- applicationは `SPEC-140` のHSTS / canonical host / mixed-content policyを維持する。
- HTTPはBusiness contentを返さずHTTPS redirectまたはedge rejectとする。

**INF-VCL-002:** Cloudflare Pages preview / stagingはCloudflare Accessで保護する。previewの既定公開を許可せず、hash URL / branch alias / custom domainを含む全到達経路で保護を検証する。Provider callbackは必要な正規経路だけを許可し、stagingでは本番Providerを使用しない。

**INF-VCL-003:** Production公開Web custom domainは一般利用者へCloudflare Access認証を要求しない。Production projectのpreview URLは保護し、公開Webと同一のAccess対象に誤設定しない。

---

# Part IV — Cloudflare Pages Web Runtime

## 12. Cloudflare Pages project boundary

4 Canonical Environmentは別Cloudflare Pages projectとする。1 project内のEnvironment Variable scopeだけでProductionとtestを共存させない。

Canonical project logical names:

```text
r39x-web-production
r39x-web-staging
r39x-web-development
r39x-web-test
```

実Provider上の名前は組織namespace制約に合わせて変えてよいが、deployment manifestでEnvironment mappingを固定する。

## 13. Runtime

- Node.js major: **24.x**
- package manager: repository `packageManager` fieldで固定したpnpm
- Vite / React / React Routerによる静的SPA（build output `apps/web/dist`）
- Node.jsはCIのbuild時だけ使用し、Pages上にNode server runtimeを置かない
- Production public source map: **禁止**
- private source map: Better Stack Error TrackingへCIからupload

**INF-VCL-004:** `package.json engines.node` は `24.x` とし、CI / RailwayのNode majorと一致させる。Pages Functions / Workers / SSR / Web BFFを導入しない。Rule prefix `INF-VCL-*` は旧Web hosting規則からの追跡用IDとして維持する。

**INF-VCL-005:** Web buildへDB credential、Stripe Secret、ZeptoMail Secret、QR key、Neon service credentialを渡さない。

### 13.1 静的Web設定・headers・routing

Pagesへserver Secretを配置しない。Web artifactに含められるのは環境別の公開API origin、Auth proxy base URL、release identifierなどの公開設定だけとする。Neon管理API / DB / SMTP / OAuth Secret、CSRF署名用Secret、Better Stack ingest credentialを `VITE_*` またはHTML / JSへ含めない。

`SPEC-050` / `SPEC-130` の詳細URLを含む直接アクセス・再読込はSPA shellへfallbackし、React Routerで解決する。存在しないassetをHTML成功応答にせず、未知画面は既存Not Found surfaceとする。静的shellに個人Data / QR / Sessionを含めない。

Pagesの静的headers設定で `SPEC-140` のCSP / HSTS / cache / scanner権限等を適用する。SSR requestごとのnonceを前提にせず、bundled external JSとbuild時hashで静的CSPを成立させる。Auth / 業務API responseのheadersはRailwayが設定する。

### 13.2 Sponsor image origin configuration

`SPONSOR_IMAGE_ALLOWED_ORIGINS` は環境別の公開設定（Secretではない）で、正規化したexact HTTPS originsのJSON配列とする。実hostは運営が所有・使用許可を確認した外部事実であり仕様で捏造しない。未設定は空配列、wildcard／IP literal／localhost／非443 port／query／path付きoriginは不正。APIのLogo URL検証とPagesの `img-src` を同じ設定revisionから生成し、build／deploymentで一致を検証する。他のCSP directiveへ画像originを追加しない。

許可集合の追加はAPIとCSPの両方への反映後だけ公開操作に使用できる。削除は該当する公開Logoの非公開化／差替え後に行う。静的設定の変更にはdeploymentが必要だが、許可済みorigin内のLogo追加・差替え・公開順・公開状態はコード変更なしで管理できる。画像upload用storage／credential／server fetchは追加しない。設定不備や画像取得FailureはLogoの公開／表示だけを安全に失敗させ、他の公開情報を空や障害に変換しない。

各Pages projectはGit自動deployでgateを迂回しないDirect Upload方式とし、GitHub Actionsで検証済みoutputをuploadする。previewをproductionへpromoteできると仮定しない。

---

# Part V — Railway Runtime / Process Topology

## 14. Railway project / environment boundary

Railwayは1つのprojectを使い、Canonical Environmentごとに、そのprojectのRailway environmentを下表のとおり1つ使用する（`test` はRailway environmentを置かない間はCIのephemeral services）。本書の「Railway environment」はRailway projectの中のenvironmentを指し、Canonical Environmentとは別の語である。Railway environmentのservice・variable・deploymentへの変更はそのenvironmentに閉じ、private networkはenvironmentごとに独立する（§82）。Cloudflare Pages（§12）とNeon（§18）はEnvironment別のprojectのままとする。

| Canonical Environment | Railway environment名 |
|---|---|
| `production` | `production` |
| `staging` | `staging` |
| `development` | `dev` |
| `test` | なし（CIのephemeral services。deployed E2Eが必要になった場合だけ `test` を追加する） |

**INF-RWY-006:** Railway environment名はProvider側の名前であり、`INF-ENV-001` の対象（application config、log field、metric label、deployment manifest、database application_name）ではない。`APP_ENV`（§15）には上表のCanonical Environment名を設定し、Railway environment名から導出しない。deployment manifestは上表の対応を固定する。上表にないRailway environmentをCanonical Environmentとして扱わず、そこにSecretを置かない。SecretはRailway Shared Variablesに置かず、読むserviceのSealed Variableとして置く（§25、§26のreaderをservice単位で保つ）。別のenvironmentのshared variableを参照・コピーしない（`INF-ENV-002`）。

**INF-RWY-007:** Railway PR environments（Bot PR environmentsを含む）を有効にしない。PR単位の検証はCI（§72）とCloudflare Pagesのpreview（`INF-ENV-003`）で行う。

**INF-RWY-008:** CI/CDが使うRailway credentialは、対象のRailway environmentに限定したproject tokenだけとし、environmentごとに対応するGitHub protected Environment Secret（§25、§42）に置く。Railwayのproduction environmentのproject tokenはProduction deployment job（§42、§68）だけが読む。Account token・Workspace tokenは、CI/CD、GitHub Secret、runtime variableに置かない。

**INF-RWY-009:** Railway environmentの複製（Duplicate Environment）では、Railwayのproduction environmentを複製元にしない。複製したenvironmentは、staged changesを承認して最初にdeployする前に次の1〜3を満たし、最初のdeployの後、利用を始める前に4を満たす。

1. Secretを複製元から写さず、複製先で新しく発行する（`SPEC-140` §46、`SEC-KEY-004`）。Sealed Variablesは複製されない（§82）。
2. 複製元から写ったSecretでない変数のうち、Environmentを識別・接続する値（`APP_ENV`、§9の `EXPECTED_*`、§10のorigin、許可するhost・originの一覧等）を複製先の値へ書き換え、その他の値（`RATE_LIMIT_CONFIG`、`TRUSTED_PROXY_HOPS` 等）を複製先の値として確認する。
3. custom domainとvolumeが複製元から写っていないことを確認する（複製時の扱いは未確認。§82）。
4. 最初のdeployの後、複製先の値で、§9のidentity validation（server processの起動時の照合）と§40のreadinessが成立することを確認する。成立するまで、そのenvironmentにcustom domainを割り当てず、利用を始めない。

各Railway environmentに最低限次のserviceを置く（`test` はRailway environmentを置く場合）。

```text
api
email-worker
reconciliation-worker
rate-limit-redis
```

Productionだけ次のmaintenance service / scheduled jobも持つ。

```text
audit-retention-purge
backup-export
alert-canary
```

stagingには `alert-canary` とrestore / backup testを必要時に安全なnonproduction dataで実行可能にする。

**INF-RWY-002:** `email-worker`, `reconciliation-worker`, `rate-limit-redis`, maintenance jobにはpublic domainを付与しない。

## 15. Common Railway runtime

- OCI base: `node:24-bookworm-slim` 系をmajor/minor digestでpin
- process user: non-root
- timezone: `UTC`
- `NODE_ENV=production` for staging / production build artifact execution
- `APP_ENV` はCanonical Environmentを別途保持
- stdout/stderrはstructured log only
- graceful shutdown: `SIGTERM` handler必須
- API / worker regionはSingapore `asia-southeast1-eqsg3a`。region変更は別仕様改定・移行検証を必要とする

**INF-RWY-003:** API / workerは同一OCI image digestを使用し、entrypointだけを分ける。

Canonical entrypoint:

```text
api                    -> node dist/apps/api/server.js
email-worker           -> node dist/workers/email-worker.js
reconciliation-worker  -> node dist/workers/reconciliation-worker.js
audit-retention-purge  -> node dist/jobs/audit-retention-purge.js
backup-export           -> /app/bin/backup-export
alert-canary            -> node dist/jobs/alert-canary.js
```

## 16. Replica policy

| Service | production | staging | development | test |
|---|---:|---:|---:|---:|
| API | 2 | 1 | 1 | 1 |
| Email Worker | 2 | 1 | 1 | 1 |
| Reconciliation Worker | 2 | 1 | 1 | 1 |
| Rate limit Redis（`rate-limit-redis`） | 1 | 1 | 1 | 1 |

`test` 列は、`test` にRailway environmentを置く場合（§14）に適用する。

Replica追加はDB pool budget checkを通過した場合だけ許可する。

**INF-RWY-004:** replica数を増やしてもscheduler / Business Cause / DB unique / `SKIP LOCKED` / advisory lockを無効化しない。

## 17. Graceful shutdown

Railwayから`SIGTERM`を受けたprocessは次を実行する。

1. readinessを即時`503`へ変更する。
2. 新HTTP request / worker claim / scheduled batch開始を停止する。
3. APIのin-flight requestは最大 **20秒** graceful drainする。ただし上流operation deadlineを延長しない。
4. Workerは新item claimを停止し、現在itemが安全に終了できる場合だけ上流15秒等のitem deadline内で完了する。
5. Provider call開始済みで結果不明のitemを「失敗」と書き換えない。`UNKNOWN_RESULT` / claim recoveryへ残す。
6. DB transaction中ならcommit / rollback結果を通常logicで確定する。kill deadlineを超える場合はconnection close後に`SPEC-150` commit-unknown ruleへ委譲する。
7. OpenTelemetry / log exporterを最大 **2秒** flushする。flush失敗でBusiness resultを変えない。
8. DB poolをcloseしprocess exitする。

**INF-RWY-005:** graceful shutdown中に新Provider side effectを開始しない。

## 17.1 Rate limit store

`SPEC-140` Part XIII の共有storeを次のとおり配置する。control semanticsは `SPEC-140`、store障害時のReliability behaviorは `SPEC-150` §58.1 を正とする。

**INF-RLS-001:** 各Canonical EnvironmentのRailway environment（§14。`test` はRailway environmentを置く場合）に `rate-limit-redis` serviceを1つ置く。Railway environmentを置かない間の `test` では、§74.1 のCIのRedis service containerを使う。このcontainerには、`INF-RLS-002`・`INF-RLS-005` と§80 項目49・50のRailway固有の条件（private network、public domain / TCP proxy、API serviceだけの接続、Railway replicas）を適用せず、永続化・`maxmemory-policy`・major version（`INF-RLS-003`・`INF-RLS-004`・`INF-RLS-006`）は§74.1 と `SPEC-170` のrate limitのTest（`TST-RLM-*`）が必要とする設定に従う。単一ノードのRedisとし、Sentinel / HA構成は採用しない。Environment間で共有しない（`INF-ENV-002`。Railwayのprivate networkはenvironmentごとに独立する）。

**INF-RLS-002:** public domain、TCP proxy、Public Accessを付与せず、Railway private networkだけで到達可能にする。接続元はAPI serviceだけとし、Email Worker / Reconciliation Worker / maintenance jobから接続しない。

**INF-RLS-003:** 永続化（Volume / AOF / RDB）を使用しない。再起動でcounterが失われることを許容し、失われたcounterの再構築は行わない。

**INF-RLS-004:** `maxmemory-policy` は `noeviction` とし、`maxmemory` を固定値で設定する。値は§68の最大admit rate（global 10,000/min等）から求めるcounter量に十分な余裕を持たせて、実装時に実測して決める。memoryが満杯のときは書き込み失敗となり、`SEC-ABU-019` に従ってFail Closedとする。`allkeys-*` のeviction policyでcounterを黙って削除しない。

**INF-RLS-005:** `rate-limit-redis` のRailway replicasは1とする。Railway replicasは水平スケールの設定でありRedis replicationではない。

**INF-RLS-006:** Redisのmajor versionは、Railwayで実際に稼働するversionとCI（`SPEC-170`）のtest用Redisで同一にする。実versionは外部事実であり、本書は捏造しない（§17.2）。

**INF-RLS-007:** Railway private network内のRedis通信のTLS提供の有無は未確認である（§17.2）。確認されるまで、private network内の平文接続を許容する。Redisに保存する値は `SEC-ABU-015` のHMAC-SHA256 hash済みkeyと時刻だけで、raw IP / Email / Auth Subject / QR / tokenを含まない。TLSが利用できると確認できた場合は、TLS必須とするか判断する。

### 17.2 Rate limit external fact verification gates

次は外部事実であり、本書は値を確定しない。各項目をIssueとして管理し、確認結果を本書または運用記録へ反映する。

| # | 確認する外部事実 | 確認の場所 | Production promotionをblockするか |
|---|---|---|---|
| 1 | Railway ingressが付与するforwarded headerと、信頼すべきproxy段数（`TRUSTED_PROXY_HOPS` の値）。本書とSPEC-140 `SEC-API-031` は暫定で `X-Forwarded-For` の右から `N` 番目を採用する | staging | Yes。staging確認前はProduction promotionしない |
| 2 | Railway Redisのprivate network内TLS提供の有無 | staging | No |
| 3 | Railway Redisの実バージョン。確認後にCIのRedis majorを同一にする（`INF-RLS-006`） | staging | Yes（実versionの確認と、CIのRedis majorとの一致が成立するまでProduction promotionしない） |
| 4 | `maxmemory-policy noeviction` と `maxmemory` をRailway Redisで設定できること | staging | Yes |
| 5 | 認証Provider（Neon Auth）がemailを同一と扱う範囲（大文字小文字、空白、Unicode正規化等）が、`SPEC-140` `SEC-ABU-024` の正規化と整合すること | staging | No（差分があれば正規化手順を拡張する） |
| 6 | 認証Provider（Neon Auth）のprovider-side rate / bot protection（`SPEC-140` `SEC-ABU-005`）がProductionで有効化でき、同一アカウント（email）への多数のIPに分散した試行を抑止する強度を持つこと。application側はIPごとの同一identifierへの試行（5回/10分）とIP全体の試行を抑えるが、多数のIPに分散した試行の総量は抑えない（`SEC-ABU-024`） | staging | Yes（`SEC-ABU-005` の要件。有効化できない、または強度が不足する場合は、Production promotionの前に別の対策を `SPEC-140` のUCRとして定める） |
| 7 | 認証Provider（Neon Auth）のGoogle OAuth callbackが、Honoの `/auth/*` を経由するか。経由する場合は、そのmethod・path（`SPEC-110` §23.1の許可表への追加）と、割り当てるrate limit class（`UCR-110-002` の案は `auth_callback`）。経由しない場合は、Hono経由ではなく本書のrate limitの対象外であることの確認 | staging | Yes。全4認証方式が必須であるため、確認前はProduction promotionしない（§18.1、`INF-RLS-008`） |

**INF-RLS-008:** #1、#3、#4、#6、#7が未確認のままProduction promotionしない。#7は、§18.1、`SPEC-060` §8.4 / §11.1.1、`SPEC-200` §27が定める全4認証方式の必須契約に従う。Googleログインを無効化・未提供にしても、#7の確認や全4方式の互換性gateを省略してProduction promotionしてはならない。Google OAuth callbackが許可表にない経路となると、`404` または `public_read` の低いIP上限で評価され、共有IPの会場Wi-Fiで来場者がログインを完了できなくなるおそれがある（`SPEC-110` `UCR-110-002`）。#2と#5は、Production promotionをblockしない。`TRUSTED_PROXY_HOPS` の誤設定は、全利用者のClient IPを1つに集約し、IP単位のruleで全員が拒否される（`SEC-API-030`）。

---

# Part VI — Database / Neon

## 18. Neon project separation

4 Canonical Environmentは別Neon projectとし、DatabaseとAuthをEnvironment単位で分離する。

**INF-DB-001:** Production Neon projectのDatabase / Auth credentialを他Environmentへ複製しない。

**INF-AUTH-001:** Auth redirect / callback allowlistはEnvironment自身のWeb originだけを登録する。Production Authがstaging / localhost callbackを受理する設定にしない。

Neon regionはAWS Singapore `aws-ap-southeast-1`とし、PostgreSQLとNeon管理Better Authを同じDB / branchに置く。業務`app` / 限定`auth_read`とProvider管理`neon_auth`の所有権を分離する。Azure、旧Stack Auth、自前Better Authへ読み替えない。Managed Authと共存しないNeon IP Allow / Private Networkingを必須化せず、TLS・専用role・最小権限で保護する。

Production Business Data / Identity / Credential / Sessionをstaging / development / test / PR branchへclone・restoreしない。非本番はsynthetic dataと独立Auth Identityで構築する。

### 18.1 Neon Authの必須設定と互換性gate

- メール＋パスワード、Google、Email OTP、Magic Linkを有効化し、全方式で新規登録を許可する。メール確認は必須、Magic Linkは5分とする。
- Googleの自前OAuth credentialとNeonが指定する正規callbackを環境別に設定する。最終SPA callbackと混同せず、productionで共有開発credential / localhost / wildcard originを許可しない。
- Neon標準メールを環境専用のZeptoMail SMTP（Neon Auth専用のAgent）で送る。SMTP credential / sender identityを業務通知用のAgent・Send Mail tokenと分離し、Neonの保護設定だけに配置する（`SPEC-120` `EML-RSD-003`）。Auth Email Webhookは追加しない。ZeptoMail SMTPで確認メール・Email OTP・Magic Linkを送れることは `SPEC-120` `OPEN-MAIL-9` で確認する（`development` で確認済み。`staging` は未確認）。
  - 設定はNeonのBetter AuthのEmail providerで「Custom SMTP provider」を選び、hostを `smtp.zeptomail.jp`、portを587、usernameを `emailapikey`、passwordをNeon Auth用AgentのSMTP passwordとする（2026-12-09〜10に `development` で確認。JPのData Centerの値）。senderはZeptoMailでドメイン認証済みのaddressとする。
  - 2026-12-09の時点で、`development` はメール確認とMagic Linkが無効で、本節と合っていなかった（運営が本節に合わせて有効にした）。Environmentを作るときは、本節の各設定を有効にしたことを確かめる。
  - Neon標準テンプレートの件名にはNeonのproject名が入る。利用者に見えるため、project名はそれを前提に付ける。
- JWTはNeonの正規issuer / audience / JWKSを固定設定してEdDSA / Ed25519で検証する。中継URLをissuerとしない。最大900秒、custom role claimを業務認可に使用しない。
- Railway中継のCookie / redirect / Origin / CORS / CSRF、Safariの第三者Cookie制限、全方式のregistration / login / reset / Logout、確認済みメール連携時の同一Subject維持を実Providerで検証する。
- `auth_read.identity_directory` の3項目・UUID形式・grantを検証する。runtimeに元tableやSession / passwordへの権限がないことをnegative testする。

Hono向けproxy完成実装、任意のManaged Auth設定、service-role Admin lookupが提供されると仮定しない。上記gate未達はProduction deployをblockedとし、独自Auth storeやClient申告へのfallbackをしない。

## 19. PostgreSQL major version

Canonical deployed PostgreSQL majorは **17** とする。

- production / staging / development / test DB integration engineはmajor 17で一致させる。
- patch/build versionはNeon managed updateに従う。
- major upgradeはstagingでfull migration / DB / concurrency / restore Testを通した後に別releaseとして実施する。

**INF-DB-002:** CI DB testがPostgreSQL major 17以外で通ってもProduction DB compatibility evidenceとして扱わない。

**INF-DB-003:** ProductionのPostgreSQL majorが17以外になった場合、application deployを自動継続せず、SPEC-180改訂またはmajor-upgrade releaseを要求する。

## 20. Required schema / extensions

Readinessは次をexactに確認する。

```text
schema app exists
schema auth_read exists / identity_directory view contract valid
extension pgcrypto exists
extension btree_gist exists
bundled migration set matches release manifest
bundled migration versions/hashes are an exact prefix of app.schema_migrations
required catalog matches exactly, or is contained when the journal is ahead (INF-HLT-006)
```

「exact」は、各項目が求める要素（同梱したmigrationのversion / source hash、required catalogの各要素の定義と状態）に対する一致である。後続releaseのexpand-only migration（§45.2 手順5）が足したjournal行とobjectを、不一致として扱わない。migrationとschemaの判定は `INF-HLT-006`（§40）による（`UCR-180-003`）。

`btree_gist` missing時にKaraoke overlap checkをapplication-onlyへfallbackしない。

## 21. Connection mode / TLS

Railway persistent runtimeはNeon **direct Postgres connection**を使用する。

- port 5432
- `sslmode=verify-full` equivalent
- Neon endpoint証明書のhostnameと信頼済みCA chainを検証する（採用driverのTLS trust storeを検証）。旧Providerのproject専用CA配布を仮定しない
- certificate verification無効化禁止
- session timezone UTC
- `application_name=r39x/<environment>/<service>`
- `statement_timeout`, `lock_timeout`は`SPEC-150`値へ接続

Migration / `pg_dump` / restoreもdirect connectionを使用する。

**INF-DB-004:** network convenienceだけを理由にtransaction-mode poolerへ切り替え、session advisory lock / migration semanticsを失わせない。

## 22. DB roles / identities

### 22.1 Role model

```text
app_runtime                NOLOGIN group role
auth_directory_owner       NOLOGIN, owns restricted identity_directory view only
app_api_runtime            LOGIN, API scoped
app_email_runtime          LOGIN, Email scoped
app_reconciliation_runtime LOGIN, reconciliation scoped
app_migrator               LOGIN, DDL / GRANT / extension（加えて、INF-SEED-003 の初期データ投入に限るINSERT）
app_incident_reader         LOGIN or temporary LOGIN, read-only business incident scope
app_audit_reader            LOGIN or temporary LOGIN, audit-only read
app_audit_maintenance_owner NOLOGIN, owns fixed audit purge function only
app_audit_purger            LOGIN, audit retention function EXECUTE only
app_backup_reader           LOGIN, logical backup read-only
app_emergency_recovery      NOLOGIN role, break-glass only
```

**INF-DB-005:** `app_runtime` groupおよびruntime login roleはsuperuser、BYPASSRLS、replication、role creation、schema ownershipを持たない。

**INF-DB-006:** `app_migrator` credentialをAPI / worker containerへ配置しない。

### 22.2 `app_api_runtime`

- `app_runtime` baseline
- Business APIに必要なSELECT / INSERT / UPDATE
- `app.audit_events` はINSERTのみ
- generic DELETEなし
- DDL / GRANTなし
- `auth_read.identity_directory` SELECTだけを認証Directory読取として許可。元の `neon_auth` は読めない

### 22.3 `app_email_runtime`

- Notification / Email support tablesと必要source readのみ
- `app.audit_events` INSERT only when upstream requires
- Order / Ticket / Reservationのarbitrary mutation権限なし
- `auth_read.identity_directory` SELECTだけを宛先解決に許可。元の `neon_auth` は読めない

### 22.4 `app_reconciliation_runtime`

- `SPEC-150` のautomatic repair対象に必要なtableだけへSELECT / bounded UPDATE / INSERT
- detection-only対象を更新可能にするgeneric grant禁止
- DDL / role management禁止

### 22.5 `app_incident_reader`

- transaction default `READ ONLY`
- SELECTのみ
- Secret / QR raw materialを返すgeneric viewを作らない
- ordinary Administrator / Staffへcredentialを配布しない

### 22.6 `app_audit_reader`

- `app.audit_events` SELECTのみ
- Business table DMLなし
- ordinary Administrator / Staffへ付与しない

### 22.7 `app_audit_purger`

- `app.audit_events` へのdirect `DELETE`権限を持たない
- migrationで作成する固定関数 `app.purge_expired_audit_events()` への `EXECUTE` のみ
- Business table SELECT / INSERT / UPDATE / DELETEなし
- role / DDL privilegeなし
- interactive human use禁止

`app.purge_expired_audit_events()` は `SECURITY DEFINER` とし、ownerはNOLOGINの `app_audit_maintenance_owner` とする。このowner roleだけが `app.audit_events` のretention DELETEに必要な権限を持ち、runtime credentialとして配布しない。`app_migrator` はmigration時だけ当該ownerへfunction ownershipを設定できる。関数は引数を取らず、`search_path` を固定し、`PUBLIC` の `EXECUTE` をrevokeする。削除条件と1回のbatch上限を関数本体へ固定するため、purge callerがcutoffや任意SQLを指定できる構造にしてはならない。

### 22.8 `app_backup_reader`

- `app` schema logical backupに必要なSELECTのみ
- DML / DDLなし
- Auth provider credentialなし

## 23. Pool sizing

Production canonical pool max:

| Service | per replica max | replicas | max connections |
|---|---:|---:|---:|
| API | 8 | 2 | 16 |
| Email Worker | 4 | 2 | 8 |
| Reconciliation Worker | 4 | 2 | 8 |
| Incident / migration / purge / backup reserved | - | - | 8 reserved |

Application + operation budgetは**40 connections**を上限とする。

Staging: API 4、Email 2、Reconciliation 2。Development/Test: API 2、Email 1、Reconciliation 1。

- pool acquisition timeout: `SPEC-150` の2秒
- idle connection timeout: 30秒
- application pool minimum: 0

**INF-DB-007:** deploy preflightは `SHOW max_connections` 等のProvider-visible値から、configured application budgetがDB max connectionの40%を超えないことを確認する。超える場合はreleaseを停止し、replicaまたはpoolを減らすかDB capacityを増やす。

## 24. Migration lock

Migrationは1 Environmentにつき同時1件とする。

```sql
SELECT pg_advisory_lock(hashtext('r39x:schema-migration'));
```

専用single connectionで取得し、migration終了時にreleaseする。初期データの投入（§45.3）はmigration jobの一部であり、lockは投入の完了後にreleaseする。lock取得上限は60秒とし、取得不能ならdeploymentを失敗させる。

**INF-DB-008:** migration lock待ちを理由に複数migration processを並行実行しない。

---

# Part VII — Secret / Key Placement

## 25. Secret stores

Canonical placement:

- Cloudflare Pages Web: server Secretなし。公開設定だけを静的artifactへ含める
- Neon Auth SMTP / Google credential: 環境専用のNeon保護設定
- Railway runtime Secret: 読むserviceのRailway Sealed Variables（Shared Variablesに置かない。`INF-RWY-006`）
- CI/CD deployment credential: GitHub Actions protected Environment Secrets
- Human break-glass / offline recovery material: project-owner-controlled encrypted recovery vault。CI / runtimeへ常時同期しない

**INF-SEC-001:** Secret valueをsource、Client bundle、Docker layer、build cache、SBOM、log、test artifact、deployment outputへ出さない。

**INF-SEC-002:** Production Secretはnonproduction Secretと共有しない。

## 26. Secret reader matrix

| Secret / protected config | Web | API | Email Worker | Recon Worker | Migrator | Purge | Backup | Human break-glass |
|---|---:|---:|---:|---:|---:|---:|---:|---:|
| Auth Directory読取 | No | API DB roleでviewのみ | Email DB roleでviewのみ | No | view / grant deployment only | No | No | No |
| API runtime DB credential | No | Yes | No | No | No | No | No | No |
| Email DB credential | No | No | Yes | No | No | No | No | No |
| Recon DB credential | No | No | No | Yes | No | No | No | No |
| migration credential | No | No | No | No | Yes | No | No | emergency only |
| 初期データの入力（`INF-SEED-002`） | No | No | No | No | Yes | No | No | No |
| Stripe secret key | No | Yes | No | Yes | No | No | No | No |
| Stripe webhook signing secret（current / previous。§30.2） | No | Yes | No | No | No | No | No | No |
| ZeptoMail Send Mail token | No | No | Yes | No | No | No | No | No |
| ZeptoMail Webhook Authentication Key（current / previous） | No | Yes | No | No | No | No | No | No |
| QR HMAC keyring | No | Yes | No | Yes | No | No | No | emergency inspect prohibited |
| QR AEAD keyring | No | Yes | No | Yes | No | No | No | emergency inspect prohibited |
| `OBS_CORRELATION_HMAC_KEY` | No | Yes | Yes | Yes | No | No | No | No |
| Rate limit store connection credential（`RATE_LIMIT_REDIS_URL`） | No | Yes | No | No | No | No | No | No |
| `RATE_LIMIT_HMAC_KEY` | No | Yes | No | No | No | No | No | No |
| `LIST_CURSOR_HMAC_KEY` | No | Yes | No | No | No | No | No | No |
| Better Stack ingest token | No | Yes | Yes | Yes | No | Yes | Yes | No |
| Healthchecks ping URL | No | No | No | No | No | No | alert-canary only | No |
| R2 write credential | No | No | No | No | No | No | Yes | No |
| backup decryption private identity | No | No | No | No | No | No | No | Yes |

**INF-SEC-003:** Stripe componentがQR keyを読む、Email Workerがmigration credentialを読む等のcross-domain Secret grantを禁止する。

## 27. QR keyring deployment

Canonical server config:

```text
QR_PROTECTION_CURRENT_VERSION=<integer>
QR_ALLOWED_READ_VERSIONS=<comma separated bounded integers>
QR_KEYRING=<sealed structured secret>
```

`QR_KEYRING`は各versionについて別々の32-byte HMAC key / 32-byte AEAD keyを持つ。

Startup validation:

1. current versionがexactに1つ存在
2. current versionがread allowlistに含まれる
3. allowlistはcurrent + migration中previousだけ
4. HMAC / AEAD keyは32 byte
5. 同一versionのHMAC / AEAD raw keyが異なる
6. unknown version / duplicate current / parse failureでReady=false

### 27.1 Routine rotation sequence

1. new version secret bundleをRailway API / Reconciliation Workerへsealed deployする。
2. old + newをread allowlistへ入れる。write currentはまだold。
3. readiness成功を確認する。
4. `QR_PROTECTION_CURRENT_VERSION` をnewへ切り替えて再deployする。
5. `SPEC-150` 10分cadence QR key migrationを実行する。
6. active old-version row=0を**連続2回の10分scan**で確認する。
7. old versionをread allowlist / keyringから除去して再deployする。

**INF-SEC-004:** rotation中も新規Token / rewrapはcurrentだけを使用し、decrypt不能rowを自動Token再発行しない。

## 28. `OBS_CORRELATION_HMAC_KEY`

- Environment別
- routine rotation 180日以内
- `OBS_CORRELATION_HMAC_KEY_VERSION` をnon-secret integerとして併設
- rotate後にold raw idempotency keyを保存してfingerprint再計算しない
- missing時はraw keyをlogするfallback禁止

## 28.1 `RATE_LIMIT_HMAC_KEY`

- Environment別（`INF-ENV-002` / `INF-SEC-002`）
- API serviceだけが読む（`INF-SEC-003`）
- routine rotation 180日以内（`SEC-KEY-006` / `SEC-ABU-016`）
- `RATE_LIMIT_HMAC_KEY_VERSION` をnon-secret integerとして併設し、counter keyに含める
- rotation直後にcounterが実質resetされることを許容する。Event当日等のpeak運用を避けて実施する
- missing時にrate limitを無効化・簡略化するfallbackを禁止する（`INF-HLT-004`）

## 28.2 Rate limit / Client IP configuration

| 変数 | 種別 | 内容 |
|---|---|---|
| `RATE_LIMIT_REDIS_URL` | Secret（Railway Sealed Variable） | private network上の `rate-limit-redis` への接続情報 |
| `RATE_LIMIT_HMAC_KEY` | Secret（Railway Sealed Variable） | `SEC-ABU-015` のHMAC key |
| `RATE_LIMIT_HMAC_KEY_VERSION` | non-secret integer | HMAC keyのversion |
| `RATE_LIMIT_CONFIG` | non-secret JSON | `SPEC-140` §68のClass IDをkeyとするobject。各classは `burst_limit`、`sustained_limit` と、追加ruleの `additional` を持つ |
| `TRUSTED_PROXY_HOPS` | non-secret integer（0以上） | Client IP導出で信頼するproxy段数（`SEC-API-030`）。`0` はdirect peerを使用する明示値 |

**INF-RLS-009:** `RATE_LIMIT_CONFIG` はZodで検証し、`SEC-ABU-010` に従ってstaging / productionで全Class IDの全値が正の整数かつcanonical ceiling以下であることを確認する。追加ruleは、§68の「Additional resource/global rule」列の各ruleへ実装が一意のrule IDを与え、`additional` に `limit` と `window_seconds` を持たせる。`window_seconds` は§68のcanonical windowと**厳密に一致**しなければならず、短縮・延長を問わず不一致はReady=falseとする。変更できるのは `limit` だけで、ceiling以下に限る（`SEC-ABU-010`）。rule ID一覧とschemaが `SPEC-140` §68の値と一致することはtestで検証する（`SPEC-170`）。

## 28.3 `LIST_CURSOR_HMAC_KEY`

`SPEC-110` §12 `API-QRY-005` のOwner / Admin list cursorの署名だけに使う。

| 変数 | 種別 | 内容 |
|---|---|---|
| `LIST_CURSOR_HMAC_KEY` | Secret（Railway Sealed Variable） | 32 byteのHMAC key。値は、32 byteをRFC 4648 §4 のbase64（標準alphabet、padding付き）で符号化した44文字とする |
| `LIST_CURSOR_HMAC_KEY_VERSION` | non-secret integer（1以上2147483647以下） | HMAC keyのversion。cursorに含める。値は10進数の正規形とし、正規表現 `^[1-9][0-9]*$` に一致し、かつ2147483647以下とする（先頭の0、符号（`+` / `-`）、空白、小数点、指数表記を含む値は形式不正）（`UCR-180-004`） |

- Environment別（`INF-ENV-002` / `INF-SEC-002` / `SPEC-140` `SEC-KEY-004`）。Environmentのclone時はclone先で新しく発行する（`SPEC-140` §46）
- API serviceだけが読む（§26、`INF-SEC-003`）
- routine rotation 180日以内。漏えいの疑いがあれば即時（`SPEC-140` §46、`SEC-KEY-006`）
- rotationでは鍵とversionを同時に替えて再deployする。新しいversionは上表の範囲（1以上2147483647以下）に収める。古い鍵を受け付ける期間（grace）は設けない。旧versionのcursorは `400 VALIDATION_FAILED` となり、Clientは先頭pageから取り直す（`SPEC-110` `API-QRY-004` / `API-QRY-005`）。Event当日等、管理操作の多い時間帯を避けて実施する
- Production（API 2 replica。§16）で、鍵をrotationするdeployの途中に新旧のreplicaが並行して応答する間は、一方のreplicaが発行したcursorが他方で一時的に `400` になりうる。これを許容し、graceの追加や署名の省略で回避しない

**INF-SEC-007:** `LIST_CURSOR_HMAC_KEY` または `LIST_CURSOR_HMAC_KEY_VERSION` の欠落・形式不正（鍵の値が上表の44文字のbase64でない、decodeして32 byteにならない、decodeした値を再encodeすると元の値と一致しない、versionが上表の10進数の正規形でない、versionが2147483647を超える）は、startup security configuration failureとしてAPIをReadyにしない（`INF-HLT-002`、`SPEC-140` `SEC-KEY-006`）。署名しないcursor、固定値・defaultの鍵、他のSecret（`RATE_LIMIT_HMAC_KEY`、`OBS_CORRELATION_HMAC_KEY`、QR keyring等）の流用またはそれからの導出へfallbackしない。この鍵を他の用途や他のSecretと共有しない（`SPEC-140` `SEC-KEY-003`）。上表の範囲外のversionを持つcursorは、現在の `LIST_CURSOR_HMAC_KEY_VERSION` と一致しないため、`SPEC-110` `API-QRY-005` のとおり `400 VALIDATION_FAILED`（`details: null`）とする（`UCR-180-004`）。

## 29. Provider webhook Secret rotation

`SPEC-140` のcurrent + previous最大24時間をそのまま実装する（ZeptoMailは24時間を手順4から数える。`SPEC-140` §46.1）。

Deployment sequence:

1. new webhook secretを用意する（StripeはProvider側で生成する。ZeptoMailはAuthentication Keyを運営が用意し、この時点ではAgentに設定しない）
2. appにcurrent / previous両方をsealed配置
3. verifierがどちらでもtimestamp / event dedupeを維持して検証
4. Provider deliveryをnewへ切替（ZeptoMailはAgentのAuthentication Keyをnewへ変更する）
5. oldを削除する（Stripeは手順2から最大24時間以内。ZeptoMailは手順4から24時間が経った後。下記）

ZeptoMailでは、手順4（Agentの鍵の変更）の後の新しい配信はnewで署名され、変える前に失敗した配信の再配信はoldの署名のまま届く（`SPEC-120` `OPEN-MAIL-5`。S-6で確認、2026-12-20）。`ts` の許容は過去24時間であり（`SPEC-140` `SEC-EML-013`）、24時間を超えて届く再配信は、どちらの鍵で署名されていても受け付けない。そのため、再配信の回数・期間によらず24時間の併用で足りる（S-5では、再配信は最初の配信から +70分までの3回だった。`SPEC-120` `OPEN-MAIL-4`）。ZeptoMailの再配信は最初の配信の署名と `ts` のまま、`ts` の許容（過去24時間。`SPEC-140` `SEC-EML-013`）の間届くため、key漏えい時を除き、手順5ではAgentの鍵を変えてから24時間が経つまでoldを削除しない（G-d9。利用者の決定、2026-12-21）。手順2から手順4までは同じ作業の中で続けて行う。その間はAgentがoldで署名しており、previousは現に使われている鍵であるため、併用期間に数えない（`SPEC-140` §46.1）。手順4から24時間を過ぎると、oldで署名された配信は `ts` の許容で必ず拒否されるため、手順5の削除が遅れても、oldで受け付ける範囲は手順4から24時間を超えない。

Compromise時はoverlapせずoldを即時revokeする。

Stripe Webhookでは、手順2で `STRIPE_WEBHOOK_SECRET` を新しいsecret、`STRIPE_WEBHOOK_SECRET_PREVIOUS` を旧secretとしてdeployし、手順5で `STRIPE_WEBHOOK_SECRET_PREVIOUS` を削除して再deployする（§30.2）。最大24時間（`SPEC-140` §46.1）は本手順の運用で守り、APIは時刻でpreviousの受付を打ち切らない。Compromise時は `STRIPE_WEBHOOK_SECRET_PREVIOUS` を置かない。

---

# Part VIII — Stripe / ZeptoMail Wiring

## 30. Stripe environment

Environmentごとにcredential / webhook endpoint / Provider object namespaceを分離する。

| Environment | Mode | Webhook target |
|---|---|---|
| production | live | `${PUBLIC_API_ORIGIN}/api/v1/webhooks/stripe` |
| staging | test | `${STAGING_API_ORIGIN}/api/v1/webhooks/stripe` |
| development | test | development API origin / controlled tunnel only when needed |
| test | test simulator or dedicated provider test account | test API origin |

**INF-PRV-001:** Production Orderへtest-mode Stripe Eventを適用しない。`SPEC-140` livemode checkを維持する。

**INF-PRV-002:** Provider Contract Smokeはstaging/test credentialだけを使用し、Production credentialを使用しない。

各環境のStripe Webhook endpointは、自アカウントのEventを受ける設定（connected accountのEventを受けない設定）で作る（`SPEC-070` §8、`UCR-070-003`）。

### 30.1 Stripe receipt host allowlist

`SPEC-140` `SEC-PAY-017` が照合に使う `STRIPE_RECEIPT_ALLOWED_HOSTS` を定める（`UCR-180-008`）。

| 変数 | 種別 | 内容 |
|---|---|---|
| `STRIPE_RECEIPT_ALLOWED_HOSTS` | 環境別の公開設定（Secretではない） | Stripe receipt URLのhostとして許可する正確なhost名のJSON配列 |

- API serviceだけが読む。Web（`VITE_*`、静的artifact）、Email Worker、Reconciliation Worker、Migratorへ置かない。receipt URLを表示する経路は `SPEC-110` `API-ORD-003` の `receipt` だけである。
- 配列の各要素は、正規形のhost名の文字列とする。正規形は、小文字ASCIIの英数字と `-` だけから成るlabelを `.` でつないだもので、空のlabelと末尾の `.` を持たない。scheme、port、path、query、fragment、userinfo、wildcard（`*`）を含む要素、IP literal（IPv4／IPv6）、`localhost`、`*.localhost`、`*.local`、正規形でない要素（大文字を含む等）は不正とする。要素の重複は1つにまとめる。
- 実hostは、運営が各EnvironmentのStripe modeで発行されるreceipt URLから確かめる外部事実であり、本書は捏造しない。Environmentごとに値を置き、Production以外の値をProductionへ流用しない（`INF-ENV-002`）。
- 照合（absolute `https`、userinfoなし、port、制御文字等）は `SPEC-140` `SEC-PAY-017` に従い、APIが応答のたびに行う。保存済みの `stripe_receipt_url`（`SPEC-100`）を照合のために書き換え・削除しない。許可集合の変更は次のdeploymentから既存のURLにも適用される。

**INF-PRV-004:** `STRIPE_RECEIPT_ALLOWED_HOSTS` が未設定（変数がない、または空文字列）なら空集合として扱い、APIはReadyになり、全Orderの `receipt` を `null` とする。値があり、JSONとして解析できない、配列でない、または不正な要素を含む場合は、startup security configuration failureとしてAPIをReadyにしない（`INF-HLT-002`、§40）。不正な値を空集合・部分集合へ読み替えたり、`https` の任意hostを許可したりするfallbackを禁止する。不正な値をlog・error responseへ出さない。

### 30.2 Stripe webhook signing secret

`SPEC-110` `API-WHK-001` の署名検証に使う秘密を定める（`UCR-180-009`）。

| 変数 | 種別 | 内容 |
|---|---|---|
| `STRIPE_WEBHOOK_SECRET` | Secret（Railway Sealed Variable） | 当該環境のStripe Webhook endpointの現行のsigning secret。必須 |
| `STRIPE_WEBHOOK_SECRET_PREVIOUS` | Secret（Railway Sealed Variable） | routine rotation（§29）の重なりの間だけ置く旧secret。任意 |

- API serviceだけが読む（§26）。Environment別（`INF-ENV-002`、`INF-SEC-002`、`SPEC-140` `SEC-KEY-004`）。
- APIは、`STRIPE_WEBHOOK_SECRET` で検証できなければ、`STRIPE_WEBHOOK_SECRET_PREVIOUS` が設定されている場合に限りそれで検証する。どちらで検証したかは `SPEC-160` §30 の `signature_secret_slot` に記録し、Webhook Receipt（`SPEC-100` §22）の列と `canonical_snapshot` には記録しない（`SPEC-140` §46.1）。previousで検証したrequestも、timestamp toleranceとEvent IDのdedupeを省かない（`SPEC-140` `SEC-KEY-007`）。

**INF-PRV-005:** `STRIPE_WEBHOOK_SECRET` が未設定（変数がない、または空文字列）なら、startup security configuration failureとしてAPIをReadyにしない（`SPEC-140` `SEC-KEY-006`、`INF-HLT-002`、§40）。`STRIPE_WEBHOOK_SECRET_PREVIOUS` が未設定（変数がない、または空文字列）なら重なりなしとし、`STRIPE_WEBHOOK_SECRET` だけで検証する。`STRIPE_WEBHOOK_SECRET_PREVIOUS` が `STRIPE_WEBHOOK_SECRET` と同じ値なら、startup security configuration failureとしてAPIをReadyにしない（`SEC-KEY-006` の重複した設定）。APIはpreviousを受け付ける期間を時刻で判定しない（§29）。値をlog・error response・readinessの応答へ出さない。

## 31. ZeptoMail environment

Environmentごとに次を分離する。

```text
ZEPTOMAIL_SEND_MAIL_TOKEN
ZEPTOMAIL_API_BASE_URL
ZEPTOMAIL_WEBHOOK_AUTH_KEY
ZEPTOMAIL_WEBHOOK_AUTH_KEY_PREVIOUS
EXPECTED_ZEPTOMAIL_MAILAGENT_KEY
EMAIL_FROM
EMAIL_REPLY_TO
APP_BASE_URL
provider message identifiers
```

Environmentごと・用途ごとに別のAgentを使う。Business Notification用のAgentと、Neon AuthのSMTP用のAgent（§18.1）を分ける（`SPEC-120` `EML-RSD-003`）。Agentの数と名前は運営が決める外部事実である（`SPEC-120` `OPEN-MAIL-8`）。アカウントのData Centerは日本（JP）であり、`ZEPTOMAIL_API_BASE_URL` は業務通知用AgentのAPI Setupの画面に表示されるhostから設定する（公開資料の例示のhostとは異なる。`SPEC-120` §24.1、`OPEN-MAIL-1` 確認済み）。

ZeptoMailの「自動メール抑制」は、全Environmentの全Agentで無効のままとする（`SPEC-120` `EML-WHK-003`）。Agent・Environmentを作るときに、無効であることを確かめる。

Production Business Email sender domainとnonproduction sender identityを混用しない。送信ドメインを `production` と `staging` で兼ねるかは運営が決める外部事実である（`SPEC-120` `OPEN-MAIL-10`）。

- `ZEPTOMAIL_SEND_MAIL_TOKEN` はEmail Workerの送信だけに使用し、secret managerからEmail Workerのruntimeだけへ渡す。
- `ZEPTOMAIL_WEBHOOK_AUTH_KEY`（入れ替え中の `ZEPTOMAIL_WEBHOOK_AUTH_KEY_PREVIOUS` を含む。§29）と `EXPECTED_ZEPTOMAIL_MAILAGENT_KEY` はAPI serviceだけへ渡す。
- `ZEPTOMAIL_API_BASE_URL` はEmail Workerへ渡す。
- ZeptoMailのProvider Result Lookup（Email Logs API）は使わないため、そのcredential（OAuth）を定義・配置しない（`SPEC-120` §28.3、G-d10。利用者の決定、2026-12-21）。

ZeptoMail webhook target:

```text
/api/v1/webhooks/zeptomail
```

Webhookは、EnvironmentごとにそのEnvironmentのBusiness Notification用Agentへ登録する。あるEnvironmentのAgentへの登録は、他のEnvironmentをカバーしない。

**INF-PRV-003:** nonproduction Emailはapproved sink / test recipientだけへ送る。Production recipient listをfixture / smoke testへ使用しない。

---

# Part IX — Worker / Scheduler

## 32. Scheduler product decision

`SPEC-150` には15秒、30秒、1分、2分等のsub-5-minute cadenceが存在するため、Railway CronだけではCanonical cadenceを満たせない。

本システムは次を採用する。

- Email Worker: Railway **persistent service**
- Reconciliation Worker: Railway **persistent service**
- 5分以上で独立してよいmaintenance: Railway Cron
- worker internal scheduler tick: **15秒**

**INF-WRK-001:** in-process schedulerはBusiness stateをmemory queueだけで保持しない。毎tick、Business Databaseのcurrent row / timestamp / state predicateからdue workを再発見する。

## 33. Email Worker

### 33.1 Runtime contract

```text
runtime: Node.js 24
entrypoint: node dist/workers/email-worker.js
production replicas: 2
logical poll: 15s
claim lease: 120s
claim expiry sweep: 30s
DB pool: 4 / replica
public HTTP domain: none
health server: Railway internal/platform healthcheck only
```

- `READY`かつ`next_attempt_at <= now`だけをclaimする。`UNKNOWN_RESULT` のJobはclaimせず、照合のprobeで扱う（`SPEC-120` §30）。
- `FOR UPDATE SKIP LOCKED`を維持する。
- Provider call中DB transactionをopenしない。
- shutdown時に新claim停止。

**INF-WRK-002:** Email Worker deployment failureはAPI deployment successと分離して扱う。新Email WorkerがReadyにならない場合、Production release acceptanceを失敗とし、旧compatible workerを維持またはrollbackする。

## 34. Reconciliation Worker

### 34.1 Runtime contract

```text
runtime: Node.js 24
entrypoint: node dist/workers/reconciliation-worker.js
production replicas: 2
scheduler tick: 15s
DB pool: 4 / replica
public HTTP domain: none
```

Reconciliation jobごとにstable advisory lock keyを持つ。

```text
r39x:recon:<canonical-internal-operation-key>
```

各replicaはdue判定後、dedicated DB sessionで `pg_try_advisory_lock()` を取得できた場合だけそのjob batchを開始する。process crash / connection closeでlockは解放される。

**INF-WRK-003:** advisory lockはDomain idempotencyの代替ではない。duplicate job invocationが発生してもrow lock / Business Cause / current-state predicate / unique constraintが最終防御となる。

## 35. Canonical cadence wiring

次は `SPEC-150` の値を変更せずInfrastructure schedulerへwireする表である。

| Target | Canonical cadence / threshold wiring |
|---|---|
| Order `PREPARED` | created >5m, every 2m |
| Checkout Attempt `UNKNOWN` | immediate, every 1m, max 30m |
| Order `AWAITING_PAYMENT` | Payment Deadline +5m, every 5m |
| Order `REVIEW_REQUIRED` | every 15m, 2h boundary |
| Stripe Webhook `FAILED_RETRYABLE` | every 1m; upstream 30m / 6 attempts |
| Stripe Webhook `REVIEW_REQUIRED` | every 15m |
| Refund `REQUESTED/PENDING` | first 30m every 2m |
| Refund later phase | 30m..6h every 30m |
| Confirmed Order entitlement completeness | every 5m |
| Ticket / Check-in consistency | every 10m |
| Karaoke Hold expiry | every 1m |
| Reservation / Karaoke Ticket relation | every 10m |
| Goods Allocation / counter | every 10m |
| Goods Handoff consistency | every 10m |
| Missing Notification Request | every 5m |
| Email queue eligibility | every 15s |
| Expired Email claim | every 30s |
| unmatched ZeptoMail webhook | every 10m, max 1h |
| QR key migration incomplete | every 10m |

**INF-WRK-004:** cadenceをRailway Cronの制約に合わせて5分以上へ丸めない。

## 36. Missed run / overlap / deployment boundary

- worker startup時に全jobのcurrent due predicateを即時評価する。
- memory上の「前回実行時刻」だけをmissing-run authorityにしない。
- `r39x_reconciliation_last_success_unixtime` 等 `SPEC-160` metricでlast successを更新する。
- `SPEC-160` alertがlast-success ageを検知できるようexportする。
- deployment drain中は新batchを開始しない。
- old replicaが終了前にnew replicaが起動してもadvisory lock / row claimで重複を抑止する。

**INF-WRK-005:** scheduled runがskip / overlapしてもDomain Stateを「実行済み」とmemoryだけで記録しない。

## 37. Consistency Review processing

Reconciliation Workerはautomatic repairが上流で明示許可された対象だけstate mutationする。Detection-only対象はCase open / metric / logまでとし、Entitlement、Check-in atomicity mismatch等をblind repairしない。

**INF-WRK-006:** `API-ADM-REC-003〜007` はworker-executed commandではなく、`SPEC-110` のoperation-specific routeとして保護された既存Hono API runtimeへ配線する。Automatic reconciliationだけを既存Reconciliation Worker runtimeへwireし、generic recovery route / 新規worker / 新規runtime subsystem / API→worker同期経路を追加しない。

---

# Part X — Readiness / Liveness

## 38. Health endpoint separation

各Railway persistent serviceは次を持つ。

```text
GET /internal/health/live
GET /internal/health/ready
```

Worker serviceにはpublic domainを付けないためhealth endpointはInternet公開されない。API serviceではresponseをgenericにし、Secret / schema detail / provider statusを返さない。

## 39. Liveness

Livenessはprocess自体がevent loopを処理できることだけを確認する。

- config parse完了後process main loopが動作
- internal fatal flagなし
- DB / Stripe / ZeptoMail reachabilityは判定しない

Success: `200 {"status":"ok"}`。

**INF-HLT-001:** transient Stripe / ZeptoMail障害をliveness failureにしてrestart loopを起こさない。

## 40. Readiness

Service自身が安全に受け付けられるかを確認する。

Common:

1. `APP_ENV` / environment identity valid
2. required config present and Zod validation pass
3. required Secret present / version valid
4. DB connection acquire within upstream 2s boundary
5. TLS connection verified
6. `app` schema exists
7. release-required migration hash / schema version present（artifactが同梱したmigration setとrequired catalogについて、`INF-HLT-006` の1〜4を満たす）
8. `pgcrypto`, `btree_gist` present
9. DB timezone UTC
10. security configuration valid

API additionally:

- QR current key available
- allowed previous key set valid
- Neon Auth issuer / audience / JWKS origin config valid syntactically
- Stripe / ZeptoMail webhook verification config present（Stripeは `INF-PRV-005` を満たす。ZeptoMailは `ZEPTOMAIL_WEBHOOK_AUTH_KEY` と `EXPECTED_ZEPTOMAIL_MAILAGENT_KEY`）
- rate limit configuration valid（`RATE_LIMIT_CONFIG` が `SEC-ABU-010` を満たす）
- `RATE_LIMIT_HMAC_KEY` とversionが存在し、`TRUSTED_PROXY_HOPS` が明示されている
- `LIST_CURSOR_HMAC_KEY` とversionが存在し、形式が正しい（`INF-SEC-007`）
- `STRIPE_RECEIPT_ALLOWED_HOSTS` が未設定または §30.1 の形式を満たす（`INF-PRV-004`）
- rate limit storeへ接続でき、必要なscriptを実行できる

Email Worker additionally:

- ZeptoMail Send Mail tokenと `ZEPTOMAIL_API_BASE_URL` present
- Email DB roleで限定Directory viewのcontract / read privilegeが成立し、元認証tableへの権限がない

Reconciliation Worker additionally:

- Stripe reconciliation credential
- QR keyring

**INF-HLT-002:** Security Configuration invalid / current key missing / unknown key version / duplicate current keyはwarning-onlyにせずReady=falseとする。

**INF-HLT-003:** readinessはStripe / ZeptoMailへlive network requestを必須にしない。Provider outageはdependency degradationとして扱いprocessをReadyのまま維持し、mutation自体は上流Reliability / Security ruleで失敗またはreconcileする。

**INF-HLT-004:** rate limit storeはProviderではなくSecurity Controlの一部である。readinessはrate limit storeへの接続とscript実行を確認し、storeに到達できない、またはconfigurationが不正な場合はReady=falseとする（`INF-HLT-002`）。新しいdeploymentはstore接続を確認できるまでactiveにならない。実行中のstore障害時は `SPEC-150` §58.1 に従い `503` でFail Closedとし、liveness（`INF-HLT-001`）はstoreを判定に含めない。APIはstore確認（接続とscript実行）を、request処理とは独立した背景のprobe（`INF-HLT-005`）が一定間隔（最大30秒）で実行し、結果をmetric `r39x_rate_limit_store_ready`（`SPEC-160` §42）として記録する。これにより、requestが少ない時間帯のstore到達不能も `OBS-ALT-042` で検知できる。

**INF-HLT-005:** `/internal/health/ready` は、requestごとにDB・Redis・外部serviceを呼ばない。APIは本節のreadiness検査（Commonの1〜10とAPI additionally）を、requestとは独立した背景のprobeが最大30秒間隔で、process内に同時に1件だけ実行し、結果をprocess内のreadiness snapshotとして保持する。`/internal/health/ready` はsnapshotだけを返す。成功時は `200 {"status":"ok"}`、失敗時は内部状態を含まない `503` とする。processの起動直後で最初のprobeが完了するまではReadyにしない。最後に成功したprobeの完了から90秒を超えてsnapshotが更新されない場合は、probe自体の停止とみなしてReady=falseにする（`INF-HLT-002`）。外部から `/internal/health/ready` を連打しても、DB / Redisへの検査は増えない（`SPEC-140` `SEC-ABU-018`）。Railway deploy healthcheckのtimeout（§41、180秒）は、最初のprobeの完了より十分長い。`r39x_rate_limit_store_ready` は、このsnapshotのrate limit store項目から、export時に算出する（`INF-HLT-004`）。最後に成功したprobeから90秒を超えた場合は、probeが停止していても0とする。processごとに、起動時に生成する低カーディナリティの `instance` labelを付け、replicaごとに別seriesとする（`SPEC-160` §42）。経過時間（30秒の間隔、90秒の失効判定）は単調時計で測り、壁時計の補正（NTP等）の影響を受けない。

**INF-HLT-006:** Common 7のmigrationとschemaの確認は、artifactが同梱したmigration set（§44 `migration_set_sha256` の対象）と、source-controlledなrequired catalogを基準とする。required catalogは、`app` / `auth_read` のschemaとそのowner、`app` のtable（種類・owner・row security）、列（型・NOT NULL・identity・generated・default）、制約（種類・定義・検証状態・deferrable・initially deferred。定義は検証状態の表記（`NOT VALID`）を含まない）、index（定義・valid・ready・live）、sequence（型・owner）を記録する。Common 7は、次の1〜4をすべて満たすときだけReadyになる（`UCR-180-003`）。

1. `app.schema_migrations` の行をversionの昇順（byte順）に並べた先頭が、同梱した各migration（versionのbyte順。versionはファイル名から `.sql` を除いたもの）のversion / source hashと順に一致する。先頭の食い違い、同梱済みの行の欠落、同梱済みの行の間への行の挿入、source hashの相違ではReadyにならない。
2. journalが同梱setより短い（DBがartifactより古い）場合はReadyにならない（§47）。
3. journalが同梱setと同じ長さなら、catalogがrequired catalogと完全に一致する。追加のobjectがあればReadyにならない。
4. journalが同梱setより長い（後続releaseのmigrationが適用済み）なら、required catalogの各要素が同一の属性で存在すればよい。追加のtable・列・制約・index・sequenceと、同梱setより後のjournal行を許容し、許容するjournal行の数に上限を設けない。required制約の検証状態がfalseからtrueへ変わったこと（`VALIDATE CONSTRAINT`）は、他の属性が同一なら同一とみなす。次の場合はReadyにならない。required要素の削除。required要素の属性の変更（contract migration、CHECKの定義の変更、required列への `SET NOT NULL` を含む）。required tableへの追加列がNOT NULLで、default・identity・generatedのいずれも持たない場合（`SPEC-100` §60）。

3と4の選択はjournalの長さで決まるため、1〜4の判定には、journalとcatalogを同じDB状態から読んだ結果だけを使う。catalogの定義を返すPostgreSQLの関数には、transactionのsnapshotではなく最新のcatalogを読むものがあるため、readinessは、journalをcatalogの前と後に読み、2回のjournalが一致したときだけ、その回のcatalogとjournalで判定する。1回目のjournal、catalog、2回目のjournalの3つの読み取りは、この順に、明示的なtransactionの外で、それぞれ独立した文（autocommitの別々のtransaction）として実行する。これにより、各読み取りは、その文の開始までにCOMMITされた状態を観測する。3つを1つのtransactionの中（REPEATABLE READ・SERIALIZABLEを含む）で実行しない。sessionの `default_transaction_isolation` に関わらず、この条件は成り立つ。migrationはDDLとjournalの行を1つのtransactionでCOMMITするので、catalogの読み取りの間にmigrationがCOMMITされれば、2回のjournalは一致しない。一致しない場合は、その回の結果を判定に使わず、journalとcatalogを読み直す。migrationのDDLはtransactionの終わりまでtableのlockを保持するため、catalogの読み取り（列のdefault等を返す関数を含む）は、そのlockを待つことがある。3つの読み取りには、接続に設定した `lock_timeout`（§21、`SPEC-150` §9 の各ロック取得につき1秒）をそのまま適用し、readinessのための別の値を設けない。lock待ちで中断した読み取り（SQLSTATE `55P03`）も、journalが一致しない場合と同じく、その回の結果を判定に使わず読み直す。読み直しには、`SPEC-150` §11 の `55P03` 行のretry budget（50msから始まるfull jitter付きのbackoff、1回の検査につき最初の読み取りを含めて4 attempts、最初のattemptの開始から最大5秒）をそのまま適用し、journalの不一致による読み直しも同じbudgetを使う（`REL-DB-011`）。読み直すと最大経過時間を超える見込みの場合は読み直さない。budgetを使い切るまでに一致した読み取りを得られなければ、その検査ではReadyにしない（fail closed）。この失敗は、required catalogとの不一致と同じreadiness failureとして記録する。この規定により、読み取りの間にCOMMITされたmigrationが許容範囲の中であっても外であっても、古いcatalogと新しいjournal、または新しいcatalogと古いjournalの組み合わせで判定しない。journalの行を伴わないDDL（migrationの外の変更）は本規定の対象外である。そのような変更は、次の検査で、その時点で適用される3または4の条件に反する場合に限り検出する（例: journalが同梱setより長いartifactでは、required要素を変えない追加の列は4により許容され、検出しない）。

本Ruleは、Common 7のmigrationとschemaの確認だけを定める。artifact自身のmigration set hashとrelease manifestの一致（§44。完全一致）と、Commonの他の項目、service別の確認は変えない。失敗は既存のreadiness failureとして記録し、新しいfailure名を追加しない。同梱setより後のjournal行の内容は、そのartifactでは検証しない（後続releaseのartifactとmigrationが検証する）。

既知の制約は次の4つとする。(a) 後続releaseのmigrationが4の許容範囲を外れる場合（required要素の削除・属性の変更、required tableへのNOT NULLでdefault・identity・generatedのない列の追加と、追加した列をその状態へ変えること）、旧artifactは4によりReadyにならない（§45.2の注記、`INF-RBK-002`）。(b) transactionの外で実行するmigration step（`CREATE INDEX CONCURRENTLY` 等。§47）では、objectがjournalの行より先に現れる。その間、journalが同梱setと同じ長さのartifact（直前のreleaseのartifact）は3によりReadyにならない。journalがすでに同梱setより長いartifactには4が適用されるため、required要素を変えない追加objectであれば、そのstepのjournal行が現れる前でもReadyのままである。また、上記の読み取りの一致の確認は、objectとjournalの行が同時に現れることを前提とする。現在のmigrationは、DDLとjournalの行を1つのtransactionでCOMMITする。transactionの外で実行するmigration stepを導入するときは、本Ruleでの扱いを先に決める。(c) 許容範囲のmigrationでも、DDLの後にCOMMITまでtableのlockを保持する時間が、上記のlock待ちの上限と読み直しの回数で決まる時間を超えると、その間の検査ではReadyにならない。lockの解放（COMMIT）の後の検査でReadyに戻る。expand-only migrationは、lockを保持する時間をこの上限より短く保つ（`SPEC-100` §60、`SPEC-190` `DEV-DB-013` のlock risk）。(d) 本Ruleが緩めるのはCommon 7だけである。後続releaseのmigrationが、`auth_read.identity_directory` の列・定義・権限、runtime roleの権限など、Commonの他の項目やservice別の確認が完全一致で確かめる対象を変えると、catalogが4の許容範囲にあっても、旧artifactはその確認によりReadyにならない（`INF-RBK-002` によりrollback対象にもならない）。

## 41. Railway deploy healthcheck

Railway service healthcheck pathは `/internal/health/ready` とする。

- API / Email / Reconciliationのnew deploymentが2xxを返すまでactive切替しない。
- healthcheck timeoutは **180秒** とする。
- Railway deploy-time healthcheckはcontinuous monitoringの代替にしない。

---

# Part XI — Build / Artifact / Deployment

## 42. CI/CD platform

CI/CDはGitHub ActionsをCanonicalとする。

Production EnvironmentはGitHub protected Environmentとして扱い、Production deployment jobにproject-owner approvalを要求する。複数のauthorized infrastructure operatorが存在する場合は2名承認を要求する。

## 43. Build reproducibility

Canonical build:

```text
corepack enable
pnpm install --frozen-lockfile
pnpm lint
pnpm typecheck
<SPEC-170 test gates>
pnpm build
```

- Node 24.x
- pnpm versionは`packageManager` field exact
- lockfile変更なしでdependency resolutionを行わない
- Production build中にproduction runtime Secretを参照しない

**INF-DEP-001:** deploy artifactはtestを通過したcommit以外からbuildしない。

## 44. Artifact identity

Releaseごとに `release-manifest.json` を生成する。

```json
{
  "release_ref": "<git-sha>",
  "git_sha": "<40-hex>",
  "pnpm_lock_sha256": "<hex>",
  "migration_set_sha256": "<hex>",
  "node_major": 24,
  "api_image_digest": "sha256:...",
  "source_map_bundle_sha256": "<hex>",
  "mounted_operation_ids": ["API-AUTH-001", "..."],
  "spec_versions": {
    "SPEC-180": "2.0.0"
  }
}
```

OCI imageはGitHub Container Registry等のimmutable digest-addressable registryへpushし、Railway staging / productionは**同一image digest**を使用する。

Cloudflare PagesはEnvironment別buildを許可するが、`git_sha`, `pnpm_lock_sha256`, `migration_set_sha256` はRailway artifactと一致しなければならない。

Webのoutput hash / 公開設定hash / Pages project ID / preview deployment ID / production deployment IDを記録する。preview検査後にrebuildせず、同じ保存済みファイルをproductionへ再uploadし、output hash一致を検証する。同一ファイルでもdeployment IDは異なる。

**INF-DEP-002:** Production deploy時に`latest` tagだけを参照しない。digest / immutable deployment IDをrelease evidenceへ保存する。

`mounted_operation_ids` は、当該releaseのHono route registry（`SPEC-110` `API-RLC-001`）に登録した `SPEC-110` のcanonical Operation IDの昇順の配列である。`SPEC-110` のOperationのうちこの配列に含まれないものは、当該releaseではmountされない（登録されない）。mountされないOperationのmethod / pathへのRequestは、`SPEC-110 §21` に従い、そのpath全体がmountされていなければ `404 RESOURCE_NOT_FOUND`、同じpathに別のmethodがmountされていれば `405 METHOD_NOT_ALLOWED`（`Allow` header付き）を返す。`SPEC-200 §7.5` は、この配列をAcceptanceのOperation集合として参照する（`UCR-RELSCOPE-001`）。

**INF-DEP-006:** `mounted_operation_ids` はbuild時にroute registryから機械的に生成し、手で編集しない。実際に登録したrouteと一致しない場合、またはstagingとProductionで値が異なる場合は、同一releaseのidentity不一致として扱い、Production promotionしない。この配列は実装範囲の記録であり、`SPEC-110` のOperationをCanonicalから外すものではない。

## 45. Migration sequence

### 45.1 Staging

1. source commit / manifest確定
2. `G1..G8`成功確認
3. staging backup snapshot / rollback point確認
4. staging `app_migrator`でmigration lock取得
5. extension / expand migration
6. bounded backfill
7. constraint validation
8. schema readiness check
9. 初期データの投入（§45.3。stagingは合成値だけを使用する）
10. Railway API / workers deploy
11. Cloudflare Pages staging projectへ静的artifactをdeploy（Access保護）
12. staging smoke / `G10` / Provider Contract Smoke

### 45.2 Production

Production releaseは次順序を固定する。

1. same commitのstaging pre-release evidence確認
2. Production backup freshness / recovery point確認
3. Production config / Secret / environment identity dry validation
4. Production migration lock取得
5. **expand-only / backward-compatible migration**実行
6. schema readiness check
7. 初期データの投入（§45.3。Productionの入力はproject-ownerが準備した実値）
8. Railway APIをsame OCI digestでdeploy
9. Railway Email Worker deploy
10. Railway Reconciliation Worker deploy
11. all Railway readiness success
12. 本番用Web artifactをProduction projectのAccess保護preview branchへDirect Upload
13. 検査harnessで本番API / Auth通信を遮断し、静的配信・routing・headers・Secret非混入・output hashを検証。合成応答はProvider / API動作の証明にしない
14. project-owner承認後、検査済みの同一outputをProduction branchへDirect Uploadし、production deployment ID / hashを記録（別deploymentでありpreviewの昇格ではない）
15. post-deploy smoke
16. deployment observation window **10分**
17. active CRITICAL/HIGH alert、readiness failure、schema mismatch（`INF-HLT-006`）、Critical smoke failureがなければrelease accepted

手順5の後のcatalogが、旧artifactにとって `INF-HLT-006` 4の許容範囲にあり、Common・service別の他の確認も成立する場合、手順5〜10（§45.1も手順5〜10）の間も稼働している旧API・旧WorkerはReadyのままである（migrationがlockを長く保持する間の一時的な例外は `INF-HLT-006` の既知の制約(c)による）。許容範囲を外れる場合（required要素の削除・属性の変更、required tableへのNOT NULLでdefault・identity・generatedのない列の追加と、追加した列をその状態へ変えること。過去のreleaseで追加した列への `SET NOT NULL` は、その列を知らない旧artifactにとって後者に当たる）、DB上の互換性は手順5のmigrationのCOMMITの時点で失われる。旧API・旧Workerのreadinessの応答は、COMMITの後の状態を観測した検査（`INF-HLT-006` の3つの読み取りがすべてCOMMITの後に行われた検査。COMMITの前に始まり、journalの不一致を検出して読み直した検査を含む）の結果が反映された時点で、互換性の喪失によりReadyでなくなる（`503`）。これとは別に、migrationがDDLの後にCOMMITまでlockを保持する間は、許容範囲の中か外かを問わず、lock待ちで読み直しの上限を使い切った検査の結果により、COMMITの前から一時的にReadyでなくなりうる（`INF-HLT-006` の既知の制約(c)）。この一時的なNot Readyは、許容範囲のmigrationならCOMMITの後の検査でReadyに戻り、許容範囲外のmigrationなら、COMMITの後の検査で互換性の喪失によるNot Readyに引き継がれる。APIは `INF-HLT-005` の背景probeのsnapshotを返すため、その時点までは直前のsnapshotの `200` を返しうる。probeが完了しないまま、最後に成功したprobeの完了から90秒を超えた場合は、`INF-HLT-005` によりその時点でReadyでなくなる。その後、手順8〜10で新artifactに置き換わるまでReadyにならず、そのmigrationの適用後は旧artifactへrollbackしない（`INF-RBK-002`）。手順6（§45.1では手順8）のschema readiness checkは、deployする新artifactのmigration setとrequired catalogを基準に判定する。

**INF-DEP-003:** Webを先に切り替えて新API contractだけを要求するdeploymentをしない。APIはold/new Webが共存できる後方互換性を先に持つ。

preview検査は本番data / Sessionを使用しない。Production API / Authの接続、実本番hostのCookie / CORS / callback確認は公開直後の安全なsmokeで行い、失敗時は旧production deploymentへrollbackする。previewだけで本番連携を実証したと扱わない。

### 45.3 Initial data seeding

`UCR-180-001`、`UCR-180-007`。Business API（`SPEC-110`）にはEvent、Entry Ticket Offering、Goods、Karaoke Sales Configuration、Exclusive Scopeの作成Operationがなく、本節はそれを追加しない。空のDBに最初の行を作る方法を定める。Karaoke Slotは、同じ実行で作るExclusive Scopeに対してだけ作る（`SPEC-090` `KRK-GEN-001` の例外）。対象、入力の項目、作成時の値、冪等の条件は `SPEC-100 §13.5`、Auditは `SPEC-160 §37` が定める。

**INF-SEED-001:** 初期データは、専用の運用コマンド（`packages/db` のCLI。名称・引数は実装のWork Planが決める）だけが投入する。migration、Business API、Browser、runtime principal（`app_api_runtime` を含む）、手作業のSQLでは投入しない。

**INF-SEED-002:** 入力は、環境ごと（stagingとproduction）のGitHub protected Environment Secretに置き、migration jobだけが読む（§26）。値はSecretではないが公開前の情報であるため、source、test fixture、log、artifact、release evidence、Pull Requestへ出さない（`INF-SEC-001`）。リポジトリに置くのは、合成値（架空の名称、予約済みdomain）の見本だけとする。stagingとdevelopment・testは合成値だけを使い、Productionの入力はproject-ownerが準備してstagingと共有しない（`INF-SEC-002`、§18 の非本番はsynthetic dataとする規則）。入力を読み、検証するのは、`SPEC-100 §13.5` の作成の候補（行が0件の対象。`DB-SEED-003`）があるときだけとする（`INF-SEED-004`）。

**INF-SEED-003:** コマンドはmigration jobの一部として、migration lock（§24）を保持したまま、`app_migrator` で実行する。schema readiness checkの後、API deployの前に置く（§45.1、§45.2）。API・workerへmigration credentialを置かず（`INF-DB-006`）、新しいDB roleを追加しない。コマンドは `SPEC-100 §13.5` の対象表（Goodsと同時に作る `app.goods_inventory` を含む）と `app.audit_events` へのINSERT、および `SPEC-100 §13.5` の判定に必要なSELECTだけを発行し、それ以外のDML・DDL・GRANTを発行しない。Productionの実行は、migrationと同じprotected Environmentのproject-owner承認に含まれ、別の承認や、break-glass（§70）の手順を要求しない。

**INF-SEED-004:** コマンドは、毎回のdeployで実行しなければならない。判定の順序は、(1) `SPEC-100 §13.5` のlockを取得、(2) 対象ごとの件数を判定、(3) 作成の候補（行が0件の対象）があるときだけ入力を読んで検証する、(4) 保留（入力の値が `null`。`SPEC-100` `DB-SEED-001`）の対象を除く、とする。作成の候補がなければ入力を読まず、入力が未設定または不正でも `NOOP` とする。作成の候補があるのに入力が未設定または不正なときは、候補がすべて保留の場合も含めて `FAILED` とする。(4) の後に作成する行がなければ `NOOP` とする。結果は次の4つのいずれかとする。`CREATED`（1行以上を作成した。COMMITの結果不明から、再照合で自分の実行のcommitを確認した場合を含む）、`NOOP`（作成する行がない）、`FAILED`（rollbackを確認できた失敗。行もAudit Eventも残らない）、`UNKNOWN_RESULT`（COMMIT送信後、acknowledgement受領前の接続断で、新しい接続による再照合（`SPEC-100` `DB-SEED-002`）でもcommitの有無を確認できなかった場合。`SPEC-150` `REL-DB-006`）。`CREATED` と `NOOP` は、どちらも成功として終了code 0で終了し、両者は機械可読な結果区分（標準出力とlogの結果の区分。`INF-SEED-005`）で区別する。`FAILED` と `UNKNOWN_RESULT` は、互いに異なる非ゼロの終了codeで終了する。終了codeの具体的な数値は実装が決める（この仕様が定めるのは、0が成功、2つの失敗が互いに異なる非ゼロであること）。`FAILED` と `UNKNOWN_RESULT` は、migration failureと同じく、deploymentを停止し、API・workerをdeployしない（§47、`INF-DEP-005`）。投入は1つのtransactionであり、`FAILED` ではDBへ部分的な行を残さない。`UNKNOWN_RESULT` では、commit済みである可能性がある行とAudit Eventを削除・修復せずに残し、新しいBusiness Causeを作らない（`REL-DB-007`）。DBへ書けない状況であるため、Consistency Review Caseは作らない。原因（DB接続）を直した後に、同じコマンドを再実行して回復する。再実行は冪等であり、commit済みなら `NOOP`、未commitなら `CREATED` になる。`FAILED` も、原因を直した後に同じ手順を再実行できる。

**INF-SEED-005:** 業務固有の出力項目（logとrelease evidence（§76）が含む、初期データの内容に関する項目）は、結果の区分、対象ごとの状態（`CREATED` / `EXISTING` / `DEFERRED`。`SPEC-100` `DB-SEED-001`）、作成した行の `public_ref`、件数、実行identity、Audit Event IDだけとする。対象ごとの状態は上記の3値だけとし、入力の値を含めない。この制限は業務固有の項目に対するものであり、`SPEC-160` §15 の共通log項目（`timestamp`、`level`、`event_name`、`service`、`environment`、`operation_id`、`operation_execution_id`、`actor_type`、`result`、`failure_class`、`error_code`、`duration_ms`、`schema_version` など）の出力を妨げない。`operation_id` は `PROVISION.INITIAL_DATA_SEED`（`SPEC-160` §9.1）、`service` は通常のBusiness APIの外で動く運用コマンドとして `RECOVERY`（§15の既存の値。新しい値を足さない）、`actor_type` は `INFRASTRUCTURE_OPERATOR` とする。`error_code` はbounded safe stringだけとし、raw exception messageを出さない。結果と共通logの対応は次のとおりとする。`CREATED` は `result=SUCCESS`（`failure_class=SUCCESS`）、`NOOP` は `result=NOOP`、`FAILED` は `result=FAILED`（`failure_class` は原因に応じて `TEMPORARY_FAILURE` / `PERMANENT_FAILURE` / `CONSISTENCY_FAILURE`）、`UNKNOWN_RESULT` は `result=PENDING`（`failure_class=UNKNOWN_RESULT`。`reliability.unknown_result.opened` を出す。`SPEC-160` `OBS-DB-004`）。入力の値とDB connection stringは、どの出力にも含めない（`INF-SEC-001`）。

**INF-SEED-006:** 初期データは、API deployの前に投入する。公開API（`API-PUB-001`、`API-PUB-005`、`API-PUB-006`、`API-PUB-008`、`API-PUB-010`）が、行のない状態で配信される期間を作らない。ただし、`DEFERRED` の対象（入力で明示した保留）に対応する公開API（Goodsの保留では `API-PUB-010`、Karaokeの保留では `API-PUB-006` と `API-PUB-008`）は、保留の間は本Ruleの対象から除く。当該EventにSlotが0件のExclusive Scopeがある状態は、`SPEC-100` `DB-SEED-001` によりコマンドの失敗（`FAILED`）としてdeploymentを止め、`EXISTING` の成功として配信しない。初期データの不足を、空の応答の許容や、APIの起動時の自動作成で補わない。

## 46. Expand / contract compatibility

Production schema evolutionは `SPEC-100` のexpand → backfill → validate → contractを維持する。

**INF-DEP-004:** destructive contract migrationは同一cutover releaseへ含めない。

Contract migrationの実行条件:

1. new schema対応releaseがProductionで成功
2. old Web / API / Worker artifactへrollbackする必要がないことを確認
3. code search / traceでold column / state / index referenceが0
4. minimum **24時間**経過
5. dedicated migration gate再実行

State rename / deletionは上流Canonical Owner変更なしに実施しない。

## 47. Migration failure

- transaction-safe migration failure: rollbackしてdeployment停止
- concurrent index等の非transactional step failure: failed object状態を確認し、forward-fix migrationを作成するまで停止
- partially applied migrationを「schema ready」としない
- application deployを先行しない

**INF-DEP-005:** Production migration failure後に旧applicationがschema-compatibleであれば旧versionを継続する。schema incompatibleになった場合はtrafficを安全に停止し、forward-fixを優先する。

---

# Part XII — Rollback

## 48. Rollback decision

Rollback trigger:

- Railway new deployment readiness failure
- Cloudflare Pages preview artifact検査または本番post-deploy smoke failure
- Production post-deploy Critical smoke failure
- migration compatibility failure
- release起因のSecurity Fail Closed異常
- active CRITICAL/HIGH alertがreleaseと明確に相関し、安全継続できない場合

## 49. Application rollback

### 49.1 Cloudflare Pages

Cloudflare Pagesの以前の成功したproduction deploymentへrollbackする。preview deploymentをrollback先やpromote対象にしない。rollback先deployment IDとpublic output hashをrelease manifestへ記録する。

### 49.2 Railway

previous known-good OCI image digestへserviceを戻す。

**INF-RBK-001:** rollbackでProvider side effect、Stripe payment、Refund、ZeptoMail acceptance、Check-in等が「なかった」ことにしない。Business Database / Provider Authority current stateをreconciliationする。

## 50. Schema rollback

- destructive down migrationをProduction rollback authorityにしない。
- backward-compatible expand schemaを残したままapplication rollbackする。
- schema defectはforward-fixを基本とする。
- historical financial / entitlement / audit rowをrollbackで削除しない。

**INF-RBK-002:** application rollback対象artifactがcurrent schemaを読めない場合はrollback禁止とし、forward-fixまたはcompatible intermediate artifactを使用する。`INF-HLT-006` の1〜4を満たさないartifactは、current schemaを読めないartifactとして扱う。1〜4を満たすことはrollbackの必要条件であり、十分条件ではない。expandが旧artifactの書き込みを拒否しないこと（追加のCHECK・UNIQUE・FK等）は、migration review（`SPEC-100` §60、`SPEC-190` `DEV-DB-014`）で確認する。

## 51. Worker rollback

Worker deployだけ失敗した場合:

1. API / Webのcompatibilityを確認
2. previous worker digestがcurrent schemaとcompatible（`INF-HLT-006` の1〜4を満たし、`INF-RBK-002` を満たす）ならworkerだけrollback
3. claim lease / advisory lock / Provider unknown itemはcurrent DB stateから再開
4. in-flight Provider resultを再送で推測しない

---

# Part XIII — Observability Infrastructure Wiring

## 52. Primary backend

Primary Observability Backendは **Better Stack Telemetry** とする。

使用責務:

- structured Application Log ingestion
- OpenTelemetry metrics ingestion
- source maps / error symbolication
- Dashboard implementation
- `SPEC-160` alert rule evaluation
- alert / incident metadata

**INF-OBS-001:** Better Stack上のmetric名、label、histogram bucket、alert threshold、samplingをSPEC-180独自値へ変更しない。`SPEC-160` manifestをsource of truthとしてconfig生成する。

## 53. Environment / dataset separation

Productionはretention classごとに別sourceを作る。

```text
r39x-production-info       30d logs
r39x-production-debug       7d logs
r39x-production-error      90d logs
r39x-production-security  180d logs
r39x-production-alertmeta 730d logs/incident metadata export
r39x-production-metrics   400d metrics
```

これらは `SPEC-160` retentionのInfrastructure実装であり、Provider保証値ではない。Better Stack契約 / planが必要retentionを設定できない場合、Production acceptanceを停止し、retentionを短縮して続行しない。

Staging / development / testはProduction sourceと別source / token / dashboard folder / alert routingを使用する。

**INF-OBS-002:** Production alert ruleは必ず`environment=production` filterを持ち、staging/test seriesでProduction pagingしない。

## 54. Ingestion

- API / worker: OpenTelemetry SDK + structured loggerからOTLP/HTTPへ非同期batch export
- Web配信: Pages build / deploy evidenceと保護されたCI source map upload。静的SPAにはWeb server logger / OTLP Secretを置かない
- Browser RUMは本書の必須observability contractではない。導入する場合もsession replay / auto-captureでPIIやraw QRを収集しない設定が先行する
- exporter bufferはbounded memoryのみ
- export failureでDB transaction / Provider callを延長しない

**INF-OBS-003:** Audit EventをOTLP sinkだけへ送り、`app.audit_events` persistenceを省略しない。

## 55. Source map / deployment correlation

CIはProduction source mapをpublic assetから除外し、Better Stack Error Trackingへprivate uploadする。

release metadata:

```text
environment
release_ref
git_sha
pages_preview_deployment_id
pages_production_deployment_id
web_output_sha256
railway_deployment_id
api_image_digest
```

をobservability resource attributeへ付与する。

## 56. Dashboard provisioning

`SPEC-160` のRequired DashboardをBetter Stack Dashboard as Code/APIで作成する。

Dashboard config repository path:

```text
infra/observability/dashboards/
infra/observability/alerts/
```

Alert / dashboard changeはPR review + config validation + staging applyを経てProductionへpromotionする。

**INF-OBS-004:** dashboard query failureをzeroへ表示する設定にしない。data freshness / last successful collectionを明示する。

### 56.1 Canonical Admin API operation deployment applicability

Canonical化済みAdmin API operation（Entry / Karaoke sales management、Admin / Staff Goods Handoff、authoritative read / filter、`API-ADM-REC-003〜007`）は、次のInfrastructure適用に従う。API contract（route / schema / precondition / capability）は `SPEC-110` がCanonical Ownerであり、本書は配置とwiringだけを定義する。

- **Route exposure:** 既存Hono API serviceの `/api/v1/admin/*` routeとしてのみ露出する。Browser / React SPAからBusiness Databaseへ直接到達する経路、Admin専用の別service / endpoint、別workerを追加しない。
- **Operation-ID registry / log / metric:** deployment registryは `SPEC-110` のOperation ID manifestをsourceとする。Application Log / Metric / Dashboard / Audit Eventは `SPEC-160` の `operation_id` / `operation_execution_id` / `request_id` correlation contractへwiringし、SPEC-180独自のOperation IDを追加しない。
- **Recovery runtime:** `API-ADM-REC-003〜007` は保護された既存Hono API runtimeのoperation-specific routeとして実行する（Reconciliation Workerや新規workerが実行するcommandではない）。Provider credential要件はoperation別である。
  - `API-ADM-REC-003〜005`: 既存Stripe provider authority / credentialを既存どおりread-only照合に使用する。
  - `API-ADM-REC-006`: Providerを照会せず、受信済みの署名検証済みWebhook receiptだけで判定する（`SPEC-120` §28.3、G-d10。利用者の決定、2026-12-21）。ZeptoMailのcredentialを要求しない。Send Mail tokenはAPI runtimeへ渡さない。
  - `API-ADM-REC-007`: provider credentialを要求しない（DB current authorityのpost-verificationのみ）。
  credentialはresponse / log / trace / fixture / artifactへ出さず、APIからworkerへの新同期経路 / 新worker / 新provider domain / 新Secretを追加しない。既存Secret storeだけを使用し、必要なprovider / secret readinessが不足する場合は該当commandをdeploy gateでblockedとする。
- **Smoke boundary:** privileged operationのsmokeはbusiness mutation / Provider writeを成立させず、authentication / authorization denial、Zod allowlist reject、route存在、readinessを確認する範囲に限定する。`API-ADM-REC-006` のsmokeはZeptoMail credentialを必要としない。Production Secret、PII、raw QR、raw provider body、Production Provider objectをsmoke fixture / artifactへ使用しない（`INF-PRV-002` / `INF-PRV-003`）。

**INF-OBS-008:** Canonical Admin API operationのdeployment registry / log / metric / Auditは `SPEC-110` Operation IDをexactに使用し、method / pathからOperation IDを推測生成しない。

**INF-OBS-009:** privileged Admin API operation smokeはProduction business mutation / Provider write / real Provider lookup / real PII / raw QR / raw provider bodyを発生させない。

## 57. Retention enforcement verification

Daily config drift jobはBetter Stack APIからsource retentionを読み、`SPEC-160` required valueと比較する。

Mismatch時:

- Production deploy gate failure
- existing Production runtimeはBusiness operationを継続してよい
- Security / Audit retention不足はHIGH operational incidentとして扱う

Audit 730日はBetter Stackではなく`app.audit_events`で別途維持する。

---

# Part XIV — Independent Alert Delivery Health Path

## 58. Primary alert delivery

Primary alert path:

```text
Better Stack metric/log query
  -> Better Stack alert evaluator
  -> Production escalation target(s)
```

Production escalation targetは少なくともoperator Emailとteam chat / push等の2 transportを持つ。Business Email用のZeptoMail Send Mail token・SMTP passwordをalert delivery credentialとして再利用しない。

## 59. Independent health path

Independent backendは **Healthchecks.io** とし、Better Stackとは別account credential / projectを使用する。

### 59.1 Canary design

Railway `alert-canary` Cronを5分ごとに実行する。

1. canary専用Better Stack sourceへsynthetic pulseを送る。
2. canary alert ruleは通常Business alertと別ruleでpulse時だけFIRINGへ遷移する。
3. canary contact pointはHealthchecks.ioのsecret ping URLへ通知する。
4. Healthchecks.ioは5分周期 + 2分graceでpingを期待する。
5. 7分以内にpingが来なければHealthchecks.io自身のEmail + second channelからincidentを通知する。

このcanaryは`OBS-*` Business metric / thresholdを変更しないInfrastructure health ruleである。

**INF-OBS-005:** `OBS-ALT-037` のalert delivery failureを、失敗したBetter Stack primary deliveryだけへ再通知する循環構成にしない。

**INF-OBS-006:** Healthchecks.io ping credentialとBetter Stack ingest / alert credentialを分離する。

**INF-OBS-007:** canary自体のRailway job停止、Better Stack ingestion / evaluation / contact delivery failure、Healthchecks ping failureのいずれでもindependent missed-heartbeatとして検知可能にする。

---

# Part XV — Audit Infrastructure

## 60. `app.audit_events` access

`app.audit_events` はBusiness Database内append-only recordとして維持する。

**INF-AUD-001:** API / worker runtimeはrequired Audit EventのINSERTだけを行い、UPDATE / DELETE権限を持たない。`app_migrator` は初期データの投入（`INF-SEED-003`、`OBS-AUD-014`）に限り、required Audit EventのINSERTだけを行い、UPDATE / DELETEを発行しない。

**INF-AUD-002:** ordinary Administrator / StaffはDB credential / SQL console / Better Stackを通じてfull Audit datasetへ直接アクセスしない。

## 61. Audit read

Full Audit readはproject-owner-authorized incident/security operatorだけが `app_audit_reader` を使用する。

Access contract:

- temporary credential、default expiration 60分
- read-only transaction
- access開始 / 終了をInfrastructure access logへ記録
- result exportはallowlisted fieldだけ
- raw QR、Secret、full provider payloadなし

## 62. Audit retention purge

Production `app.audit_events` retentionは `SPEC-160` の **730日**を維持する。

Railway Cron:

```text
job: audit-retention-purge
schedule: daily 17:15 UTC (= 02:15 JST)
principal: app_audit_purger
batch: 5000 rows / transaction
```

Canonical purge primitive:

```sql
CREATE OR REPLACE FUNCTION app.purge_expired_audit_events()
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, app
AS $$
DECLARE
  deleted_count integer;
BEGIN
  WITH victims AS (
    SELECT id
    FROM app.audit_events
    WHERE occurred_at < transaction_timestamp() - interval '730 days'
    ORDER BY occurred_at, id
    LIMIT 5000
  )
  DELETE FROM app.audit_events a
  USING victims v
  WHERE a.id = v.id;

  GET DIAGNOSTICS deleted_count = ROW_COUNT;
  RETURN deleted_count;
END;
$$;

REVOKE ALL ON FUNCTION app.purge_expired_audit_events() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.purge_expired_audit_events() TO app_audit_purger;
```

`app_audit_purger` には `app.audit_events` のdirect `DELETE`をgrantしない。Cron executionはこの関数を繰り返し呼び、戻り値が5000未満になるまでpurgeする。1 executionのwall-clock上限は10分とし、上限到達時は失敗として観測し、次回実行へ残件を持ち越す。predicate外rowをdeleteしてはならず、Business tableへDMLできない。

Purge evidence:

- release / job execution ID
- start / end timestamp
- cutoff timestamp
- deleted row count
- principal ref
- success / failure

をstructured Security/Infrastructure logとして100%記録する。Secret / deleted row bodyを記録しない。

**INF-AUD-003:** purge credentialにOrder / Ticket / Reservation / Goods / Check-in / Notificationのmutation権限を与えない。

## 63. Temporary support export

Audit / incident support exportは次を満たす。

- `app_audit_reader` / `app_incident_reader`からallowlisted query
- encrypted artifact
- project-owner-authorized recipient only
- 7日以内自動削除
- export generation / download / deletionをInfrastructure access logへ記録
- development/test datasetへimport禁止

---

# Part XVI — Backup / Restore

## 64. Production backup architecture

Productionは二層とする。

### 64.1 Provider-native backup

- Neon Production projectでPITRを有効化する。
- configured recovery windowは**7日**とする。
- これは本システムのConfiguration Targetであり、Neon SLA保証値とは扱わない。

契約planがこのwindowとAuthを含む復元要件を満たすことを事前検証し、満たせなければ公開を停止する。Provider-native recoveryは同居する `neon_auth` のIdentity / Credential / Sessionを含み得るためProduction-classとして管理する。認証データの保護はこの7日間のProvider側復旧範囲に限定し、独立した認証長期backupは作成しない。期間外の認証情報喪失をR2だけで回復できると保証しない。

Internal operational objective:

```text
RPO target: <= 15 minutes
RTO target: <= 4 hours
```

これはProvider保証ではなく本システムの運用目標である。

### 64.2 Off-site logical backup

Cloudflare R2にProduction-class encrypted logical backupを保存する。

Railway `backup-export` Cron:

```text
schedule: daily 18:30 UTC (= 03:30 JST)
source: Neon direct connection
principal: app_backup_reader
format: pg_dump custom format
scope: app schema
compression: enabled
client-side encryption: age/X25519 recipient encryption
```

Backup workerが持つのは**encryption public recipient**だけであり、decrypt private identityを持たない。

R2 credentialはProduction backup bucketへのPut/Listに限定し、development/test bucket credentialと共有しない。

Retention:

- daily backup: 35日
- calendar month first successful backup: 400日

R2 lifecycle ruleとweekly drift checkの双方でexpiryを検証する。

**INF-BKP-001:** backup archiveをBusiness Databaseのlive read sourceにしない。

**INF-BKP-002:** backupへapplication Secret、Stripe / ZeptoMail key、QR cryptographic key、Session credentialを含めない。

この禁止はR2へexportするlogical backupの契約である。`pg_dump`の対象は `app`のみとし、`neon_auth` / `auth_read` / role password / 認証Credential / Sessionを含めない。Provider-native recoveryは第64.1節の機密境界で別管理する。`auth_read`はrestore後にdeployment管理のview / grantとして再作成する。

## 65. Backup verification

Daily backup job success条件:

1. `pg_dump` exit 0
2. encrypted object upload 2xx
3. object size > 0
4. SHA-256 checksum / manifest保存
5. latest backup age metric更新
6. R2 HEAD/read metadataでobject存在確認

Weekly:

- latest 7 daily objectsが期待prefixに存在
- lifecycle config driftなし
- decrypt private keyなしでworkerがplaintextを読めないことを確認

## 66. Restore rehearsal

### 66.1 Monthly staging restore rehearsal

staging synthetic dataset backupをPostgreSQL 17 isolated test DBへrestoreし、次をTestする。

- all migrations / schema objects
- `pgcrypto`, `btree_gist`
- named constraints
- `app.audit_events`
- row counts / checksums
- application schema readiness
- post-restore reconciliation dry run

### 66.2 Quarterly Production recovery rehearsal

Production dataをdevelopment/testへ複製しないため、Production backup rehearsalは一時 **Production-class Recovery Quarantine** で行う。

- project-owner approval必須
- dedicated temporary Neon projectまたはisolated PostgreSQL instance
- Cloudflare Pages / normal Railway serviceを接続しない
- Stripe / ZeptoMail credentialなし
- Neon Auth public endpointをapplicationから使用しない
- Provider-native restoreで認証dataを含む場合は通常Auth endpoint / OAuth / SMTP送信からも隔離する。複製Sessionが利用可能にならないことを確認する
- QR HMAC / AEAD keyを配布しないためraw QR表示 / scan不可
- infrastructure operatorだけがread-only verification
- rehearsal完了後24時間以内にquarantine dataを破棄

Verification:

1. backup decrypt / restore成功
2. schema version / extension一致
3. Audit Event row preservation
4. financial / entitlement row count consistency
5. foreign key / constraint validation
6. Provider IDsは外部Providerへwriteせずread-only reconciliation plan生成のみ

**INF-BKP-003:** restore rehearsalを理由にProduction Stripe / ZeptoMail credentialをquarantineへ配置しない。

## 67. Production restore authorization

Production restoreはproject-owner承認 + emergency recovery identityを要求する。

Procedure:

1. incident宣言、writes停止
2. desired recovery pointをBusiness / Provider evidenceから決定
3. source backup / PITR point checksum / timestamp記録
4. restore targetをProduction-class quarantineとして作成
5. Secretはcloneせず新規発行 / 再配置
6. schema / Audit / invariants verify
7. Stripe current authorityを**read-only**再照合（ZeptoMailは照会しない。`SPEC-120` §28.3）
8. unknown Payment / Refundを`SPEC-150` reconciliationへ送る。Emailは、Email WorkerとMissing Notification Request recoveryを止めたまま、復元したDBの業務事象の欠けた通知を `BLOCKED` として補完し、`CLOSED` 以外のJobを `BLOCKED` + `EML_PROVIDER_RESULT_UNRESOLVED` Consistency Reviewにし、result `PREPARED` のAttemptを `UNKNOWN` に、Jobの `last_failure_class` を `RESTORE_UNVERIFIED` にする（`SPEC-120` §25.2）。完了するまでEmail Workerを起動しない
9. DNS / API / Web cutover
10. post-restore reconciliation完了までhigh-risk mutationを必要に応じfail closed
11. old productionをread-only/frozen保持してincident close後に処理

cutover前に、Provider提供手順で復元された旧Sessionを利用不能化し、既発行JWTの900秒上限が経過し新環境で受理されないことを検証する。認証CredentialをapplicationのSQLで直接変更しない。失効・再認証・再発行手順が検証できなければAuth / Business APIを公開しない。復元後のAuth Subjectと既存Profileの対応を照合し、Email一致による履歴再割当てを行わない。R2の`app`だけからの復元ではAuthが復元されない制約をincident判断に明示する。

**INF-BKP-004:** restoreでStripe charge / Refund / ZeptoMail acceptanceを巻き戻したことにしない。

---

# Part XVII — Production Infrastructure Access

## 68. Machine identities

Productionへの新しいartifactのdeployはdedicated GitHub Actions deployment identityを使用する。§69 が許す、Railwayのproduction environmentでの画面からのdeploy（稼働中と同じimage digestの再deployとrollback）だけを例外とする。

Credential scope:

- Cloudflare Pages Production project deployのみ
- Railway production environmentに限定したproject tokenによるdeployのみ（`INF-RWY-008`）。Account token・Workspace tokenを使用しない
- GitHub Container Registry push/pull required repositoryのみ
- no DB runtime password unless migration job

Migration jobは別GitHub protected Environment Secretとして`app_migrator` credentialを読む。

## 69. Human access

Standing human accessを最小化する。

- normal Administrator UI role != infrastructure operator
- normal Staff role != infrastructure operator
- Neon Dashboard Owner権限はproject-owner / approved infrastructure operatorのみ
- Production DB write SQL consoleを通常運用に使用しない
- Production Secret read-back可能なstoreを常用しない。Railwayはsealed、Neon Auth provider設定は保護し、Pages Webにはserver Secretを置かない
- Railway workspace（Railway projectが属する）のmemberはproject-owner / approved infrastructure operatorだけとし、通常の作業には必要最小のrole（Deployer等）を使う。Railwayのenvironment単位の権限（Restricted environment）を使えない間は、environment単位でmemberのアクセスを制限できないものとして扱い、member数を最小に保つ。Sealed Variablesは読み戻せない（§82）
- Restricted environmentを契約planで使える場合は、Railwayのproduction environmentをRestrictedにする。使えるかは契約planに依存し、本書は確認済みとしない（§82）
- Railwayのproduction environmentへの新しいartifactのdeployは、§42のProduction deployment jobだけで行う。Railwayのproduction environmentのserviceをGitHub repositoryからの自動deployに接続しない（imageはdigestで指定する。§44）。公式資料にprotected environmentの記載がなく、本書はその機能を前提にしないため（§82）、承認は§42のGitHub protected Environmentで行う
- 人が画面またはCLIで行う、Railwayのproduction environmentのvariableの変更と、次の画面からのdeployは、project-owner（またはapproved infrastructure operator）だけが行う。§42の承認を経たProduction deployment jobが `INF-RWY-008` のproject tokenで行うvariableの設定は、この箇条の対象ではない
  - Secret rotationの手順（§27.1、§28〜§29）で変える変数（Secretかどうかを問わない）の変更に伴う、稼働中と同じOCI image digestの再deploy。image digestを変えない
  - rollback（§49.2）。戻し先は、Railwayのproduction environmentへのdeployとしてrelease evidence（§76）に記録されたimage digestに限る
- 上のvariableの変更と画面からのdeployは、deployment ID、image digest、変更した変数の名前（値は書かない）、理由、実施者、日時を運用記録に残す。新しいreleaseではないため、release evidence（§76）には含めない（`INF-DEP-002` はreleaseのdeployに適用する）

## 70. Break-glass

Break-glass対象:

- active Administrator count=0のbootstrap
- migration/restore disaster recovery
- credential compromise rotation

Procedure:

1. project-owner approval
2. `recovery_execution_id`生成
3. temporary operator credentialを発行
4. exact runbookだけを実行
5. active Administrator bootstrapでは `SPEC-150` precondition / advisory lockを維持
6. operation終了後credential revoke
7. secret rotationが必要なら即時実行
8. Infrastructure access log + required Audit Eventを確認

**INF-SEC-005:** `recovery.exception.execute`をarbitrary SQL、generic state editor、DB superuser permissionへ変換しない。

**INF-SEC-006:** emergency recovery identityは通常API runtimeへ常時配置しない。

---

# Part XVIII — Test / Deployment Gate

## 71. Canonical Test groups

`SPEC-170` のgroupをexactに使用する。

```text
G1 unit
G2 db-migration
G3 db-integration
G4 api
G5 security
G6 reliability-recovery
G7 observability
G8 e2e
G9 provider-contract-smoke
G10 hot-concurrency
```

## 72. Gate matrix

| Stage | Required groups | Notes |
|---|---|---|
| Pull Request | G1..G8 | production Secret/dataなし。Critical retry=0 |
| Merge commit | G1..G8 | merge commit SHAで再実行、release candidate evidence生成 |
| Staging pre-release | G1..G8 + G10 + G9 | G9はprotected staging/test Provider credentialで実行 |
| Production promotion | same SHAのG1..G8 + G10 + G9 evidence required | Production credentialでTestを再実行しない |
| Nightly | G1..G8 + G10 + G9 | hot contention / recovery / provider drift検知 |

**INF-TST-001:** Production releaseではG9 credentialを必ずprovision済みにする。StagingでG9 credential outageが発生した場合はstaging deploy自体を調査可能状態に残してよいが、Production promotionはblockedとする。Production credentialで代替しない。

## 73. Retry / quarantine

- Local default runner retry: 0
- CI gating runner retry: 0
- Critical Test retry: 0
- Critical Test quarantine: 禁止
- diagnostic rerunはoriginal failure確定後のnon-gating最大1回

**INF-TST-002:** diagnostic rerun passでoriginal failureをProduction pass evidenceへ書き換えない。

## 74. Database migration gate

G2は少なくとも次をProduction deploy前に成功させる。

- PostgreSQL 17
- `pgcrypto`
- `btree_gist`
- 0から全migration
- prior supported schemaからforward migration
- Audit append-only grants
- runtime / migrator / audit / purge role grants
- schema readiness check
- 旧artifactのreadiness（`SPEC-170` §22 項目9、`INF-HLT-006`）

## 74.1 Rate limit store gate

rate limit storeのTestは実Redisで実行する。CIはRedisをservice containerとして起動し、`TEST_REDIS_URL` を渡す。`TEST_REDIS_URL` が未設定または到達不能の場合、Testはskipではなくfailする。ローカルでは開発者が接続先を用意する。Redis major versionは `INF-RLS-006` に従う。fake storeは `SPEC-170` が許す範囲でAPI層のTestにだけ使い、Lua等のatomic操作・TTL・memory満杯・時刻の証明には使わない。

**INF-TST-004:** rate limitのTestのgroup割当は `SPEC-170` `TST-RLM-010` に従う（新しいgroupを定義しない）。実Redisを使うTest（`TST-RLM-001〜003`）は **G5 security** に属し、G5はPull Requestとmerge commitの必須gate（G1..G8。§72）に含まれるため、CIはG5を実行するjobでRedisのservice containerを起動する。G10は、rate limitのTestの必須gateではない（実Redisの並行Testは、G5でbarrier付きの決定的なCaseとして実行する）。

## 75. Production Provider Contract Smoke

G9はstaging / test Provider accountで実行する。

- Stripe Checkout / lookup / webhook contract
- ZeptoMail send / correlation（`client_reference`）/ webhook signature contract
- Neon Auth verification / server lookup contract

Production Business Data、Production Email list、Production QR、Production Provider objectを使用しない。

**INF-TST-003:** privileged Admin API operationのsmokeは、Productionのbusiness mutation / Provider write / real PII / raw QR / raw provider bodyを発生させず、authentication / authorization denial、Zod allowlist reject、route存在、readinessだけを確認する。smoke fixture / artifactへSecretを残さない。

## 76. Release evidence

Production promotionに必要なevidence:

```text
git SHA
release manifest hash
G1..G10 result set as required
runner retry count=0 evidence
critical quarantine count=0
staging deployment IDs
staging readiness/smoke result
provider contract smoke result
migration set hash
initial data seeding result（区分、対象ごとの状態、public_ref、件数、実行identity、Audit Event ID。値を含めない。INF-SEED-005）
production backup freshness check
production config drift check
approval actor ref
```

---

# Part XIX — Infrastructure Failure Boundary

## 77. Failure matrix

| Failure | Infrastructure action | Forbidden action |
|---|---|---|
| Cloudflare Pages deploy failure | preview検査未達では本番uploadしない。本番失敗ではprevious productionへrollback | preview昇格の仮定 / partial client releaseをsuccess扱い |
| Railway API readiness failure | new deployment activateしない / rollback | DB constraint skip |
| Email Worker down | restart / old compatible worker保持 / queue DBから再発見 | Order rollback |
| Reconciliation Worker down | restart / missed due scan / alert | Provider unknownをsuccess扱い |
| DB unavailable | Ready=false where required / 503 / fail closed | empty data / sold-out偽装 |
| migration failure | deployment stop / forward-fix | application-only fallback |
| initial data seeding failure（`FAILED`） | deployment stop / API・workerをdeployしない / 入力または原因を直して同じ手順を再実行 | 部分的な行を残したままAPIを配信 / 手作業のSQLで投入 / 実値をlogやrepositoryへ出す |
| initial data seeding result unknown（`UNKNOWN_RESULT`） | deployment stop / API・workerをdeployしない / commit済みの可能性がある行とAudit Eventを残す / 接続を直して同じコマンドを再実行（再照合） | blind再INSERT / 行やAudit Eventの削除・修復 / 成功として続行 |
| Stripe outage | API remains live but operation fails/reconciles | process restart loop / fake payment success |
| ZeptoMail outage | Email queue retains state | confirmed purchase rollback |
| observability sink outage | bounded buffering / freshness stale | unbounded memory / raw log fallback |
| Audit persistence failure | upstream high-risk transaction semanticsを維持 | external logでAudit代替 |
| alert delivery failure | independent Healthchecks path | same broken pathだけへ通知 |
| backup job failure | alert / next safe retry | backup success偽装 |
| secret invalid | Ready=false | default secret / plaintext fallback |
| rate limit store unavailable | API `503 TEMPORARY_UNAVAILABLE` でFail Closed、新deploymentはReady=false、storeを復旧する | limiter off / unlimited / process-local counterだけでの継続 |

---

# Part XX — Traceability

## 78. Infrastructure Rule Traceability

| Infrastructure rules | Primary upstream trace |
|---|---|
| `INF-ARC-*`, `INF-ENV-*` | `INV-010-01〜10`, `SEC-KEY-*`, `OBS-SEC-*`, `TST-DAT-*` |
| `INF-RLS-*` | `SEC-ABU-*`, `SEC-API-024〜025`, `SEC-API-030`, `REL-SEC-003〜007`, `OBS-SEC-007〜009`, `TST-RLM-*` |
| `INF-VCL-*`, `INF-RWY-*` | `SEC-WEB-*`, `SEC-AUTH-*`, `SEC-KEY-003〜005`, `REL-GEN-*`, `REL-TMO-*`, `OBS-LOG-*` |
| `INF-DB-*` | `DB-ARC-*`, `DB-MIG-*`, `DB-TXN-*`, `SEC-DB-*`, `REL-DB-*`, `TST-DB-*` |
| `INF-AUTH-*` | `SEC-AUTH-*`, `REL-AUTH-*`, relevant `API-AUTH-*` |
| `INF-SEC-*` | `SEC-KEY-*`, `SEC-QR-*`, `OBS-COR-*`, `REL-TQR-*`, `API-QRY-005`, `TST-SEC-*` |
| `INF-PRV-*` | relevant `API-WHK-*`, `API-WHK-EML-*`, `EML-RSD-*`, `SEC-PAY-*`, `SEC-EML-*`, `REL-PAY-*`, `REL-EML-*`, `REL-WHK-*`, `TST-PRV-*` |
| `INF-WRK-*` | `EML-*`, `REL-KRK-*`, `REL-EML-*`, `REL-REC-*`, `OBS-REC-*`, `TST-REC-*` |
| `INF-DEP-*`, `INF-RBK-*` | `DB-MIG-*`, `REL-GEN-*`, `REL-DB-*`, `TST-FLK-*`, `TST-TRC-*` |
| `INF-SEED-*` | `DB-SEED-*`, `REL-AUTH-008`（out-of-band投入の前例）, `OBS-AUD-014`, `BR-EVT-001`, `KRK-GEN-001`, `TST-SEED-*` |
| `INF-HLT-*` | `SEC-KEY-006`, `REL-DB-012`, `DB-MIG-005`, `OBS-ALT-014`, `TST-SEC-*`, `TST-DB-003` |
| `INF-OBS-*` | `OBS-GEN-*`, `OBS-LOG-*`, `OBS-MET-*`, `OBS-ALT-*`, `OBS-SEC-*`, `TST-OBS-*` |
| `INF-AUD-*` | `OBS-AUD-*`, `SEC-PII-*`, `TST-OBS-*`, `TST-CON-AUDIT-*` |
| `INF-BKP-*` | `DB-FK-*`, `SEC-DB-011〜012`, `REL-GEN-*`, `OBS-AUD-*`, `TST-DB-*` |
| `INF-TST-*` | all `TST-*`, especially `TST-FLK-*`, `TST-TRC-*`, `TST-PRV-*`, `TST-CON-*` |

## 79. `INV-010-*` infrastructure preservation

| Invariant | Infrastructure protection |
|---|---|
| `INV-010-01` | Order DB authority、migration stop、backup / restore |
| `INV-010-02` | replica-safe DB constraint / same artifact / webhook dedupe wiring |
| `INV-010-03` | real PostgreSQL + constraint readiness、critical concurrency gate |
| `INV-010-04` | `btree_gist` readiness、Karaoke cadence、no fallback |
| `INV-010-05` | QR key fail-closed、DB atomicity、Staff API remains server-side |
| `INV-010-06` | Email Worker independent failure domain、ZeptoMail outage does not rollback |
| `INV-010-07` | migration / transaction compatibility、DB as SoR |
| `INV-010-08` | Auth / DB environment separation、least privilege、no UI-only authority |
| `INV-010-09` | Stripe secret only server-side、Client build has no authority secret |
| `INV-010-10` | worker claims / locks / same Provider key reconciliation / gate tests |

---

# Part XXI — Acceptance Criteria

## 80. Acceptance Criteria

SPEC-180は次をすべて満たしたとき受入可能とする。

1. Web=React SPA/Cloudflare Pages、API=Hono/Railway、DB=Neon PostgreSQL、Auth=Neon Auth、Payment=Stripe、Email=ZeptoMailを維持している。
2. Browser / React SPAからBusiness Databaseへの直接Business mutation経路がない。
3. `production`, `staging`, `development`, `test` がCloudflare Pages（Environment別project）/ Railway（1つのprojectの中のEnvironment別environment。§14）/ Neon（Environment別project）/ Provider credential / observabilityで分離される。`test` は§8.1の表に従い、Cloudflare PagesのprojectとRailway environmentはdeployed E2Eが必要な場合だけ、NeonのprojectはProvider contractが要求する場合だけ置き、置かない間はCIのephemeral services（PostgreSQL 17を含む）を使う。
4. Production Secret / QR protected material / Session material / Business Dataがdevelopment/testへ流れない。
5. Node 24.x、PostgreSQL 17、`pgcrypto`, `btree_gist`がdeployment manifest / readiness / testで一致する。
6. runtime / migration / incident read / Audit read / Audit purge / backup / emergency recovery identityが分離される。
7. Production DB TLS certificate verificationが有効である。
8. `app_runtime`相当runtime roleがDDL / GRANT / superuser権限を持たない。
9. migration failure時にProduction deploymentが停止する。
10. schema / extension mismatchをReadyとして扱わない（schema mismatchの判定は `INF-HLT-006`）。
11. invalid Security Configuration、missing current Secret、unknown QR key versionをwarning-onlyにしない。
12. Hono API、Email Worker、Reconciliation Workerが独立Railway serviceである。
13. Worker public domainが存在しない。
14. Email Worker 15秒、claim expiry 30秒、Karaoke Hold expiry 1分を含む `SPEC-150` cadenceが変更なくwireされる。
15. Railway Cronの制約を理由にsub-5-minute cadenceを丸めない。
16. scheduler duplicate / overlapでもDB lock / Business Cause / constraintによりInvariantが破れない。
17. deployment中のworker drainがnew claimを停止し、Provider side effect result unknownを偽装しない。
18. ReadinessとLivenessが分離され、Stripe / ZeptoMail瞬間障害でprocess restart loopにしない。
19. Railway deploy-time healthcheckだけをcontinuous monitoringの代替にしない。
20. Secret reader matrixに不要なcross-domain Secret accessがない。
21. QR rotationがcurrent + explicit previous version、current-only write、10分migrationへ接続される。
22. `OBS_CORRELATION_HMAC_KEY` がEnvironment別かつSecretとして配置される。
23. Better Stackで `SPEC-160` log / metric / dashboard / alert / sampling / retention contractがwireされる。
24. `SPEC-160` metric名 / label / bucket / thresholdをSPEC-180で再定義していない。
25. Production log / metric / Security / alert metadata retentionがInfrastructure configとして検証される。
26. `OBS-ALT-037` alert delivery failureがHealthchecks.io independent pathで検知可能である。
27. independent alert pathがprimary Better Stack credentialと別credentialを使用する。
28. `app.audit_events` runtimeがINSERT-onlyで、ordinary Administrator / Staffがdirect readできない。
29. `app_audit_purger` がBusiness state変更権限を持たない。
30. Audit 730日purgeがfixed predicate / bounded batchで実行され、purge自身のsecurity evidenceが残る。
31. temporary support exportが7日以内に削除される。
32. Production PITR configurationとoff-site encrypted backupが存在する。
33. backup workerがbackup decrypt private keyを持たない。
34. restore rehearsalがProduction Dataをdevelopment/testへコピーしない。
35. restore後にStripe Authorityとのreconciliationが可能であり、Emailは復元したDBから自動で再送されない（`SPEC-120` §25.2）。
36. rollbackでProvider side effectを消したことにしない。
37. Cloudflare Pages / Railway application rollbackがschema backward compatibilityを検証する。
38. Production releaseはsame commit / artifact manifest / migration hashへ追跡できる。
39. `SPEC-170` G1..G8 merge gate、G10 pre-release、G9 nonproduction Provider smokeがProduction promotionへ接続される。
40. Critical Test runner retry=0、Critical quarantine禁止を維持する。
41. diagnostic rerun passでoriginal gate failureを上書きしない。
42. Production Provider credential / Production Business DataをTestへ使用しない。
43. `UCR-130-001〜004/006`, `UCR-150-001〜002`, `UCR-170-001` のcanonical operationを既存Hono API route / 既存runtimeへ配置し、`UCR-130-005` のみ未反映として推測配置しない。
44. emergency recovery identityがordinary Administrator / `recovery.exception.execute`をgeneric SQLへ昇格させない。
45. deployment / rollback / worker recovery / backup restore procedureがAI実装agentにより再現可能な具体度で定義されている。
46. Canonical Admin API operationはHono API route以外の経路・別service・別workerで露出しない。
47. deployment registry / log / metric / Auditは `SPEC-110` Operation ID manifestをsourceとし、`SPEC-160` の `operation_id` / `operation_execution_id` correlationへwiringする。
48. privileged Admin API operation smokeはProduction business mutation / Provider write / real PII / raw QR / raw provider bodyを発生させない。
49. 各Canonical EnvironmentのRailway environment（`test` はRailway environmentを置く場合だけ。置かない場合は `INF-RLS-001` のCIのRedis service containerを使い、この項目の配置・接続の条件を適用しない）に `rate-limit-redis` が1つ置かれ、public domain / TCP proxyを持たず、API serviceだけが接続する。`rate-limit-redis`（Railway environmentを置かない間の `test` ではCIのRedis service container）はEnvironment間で共有されない。
50. `rate-limit-redis` は永続化なし、`noeviction`、固定 `maxmemory` で、Railway replicasが1である。Railway environmentを置かない間の `test` のCIのRedis service containerは `INF-RLS-001` に従う。
51. `RATE_LIMIT_REDIS_URL` と `RATE_LIMIT_HMAC_KEY` がAPI serviceだけに配置され、他serviceやClientへ出ない。
52. rate limit configuration不正、store接続不能、`TRUSTED_PROXY_HOPS` 未設定でAPI readinessがfalseになる。
53. Production promotion前に `INF-RLS-008`（#1 `TRUSTED_PROXY_HOPS` の検証、#3 Redisの実versionとCIのRedis majorの一致、#4 Redisの `maxmemory-policy` / `maxmemory` の設定、#6 Providerのrate / bot protection、#7 Google OAuth callbackの経路）が完了している。Googleログインの無効化・未提供を理由に#7や§18.1の全4方式の互換性gateを省略していない。
54. rate limitの実Redis Testは、`SPEC-170` `TST-RLM-010` のgroup（G5）で、Pull Requestとmerge commitのgateとして実行される（`INF-TST-004`）。
55. Release Manifestの `mounted_operation_ids` がbuild時にroute registryから生成され、stagingとProductionで一致する（`INF-DEP-006`）。
56. 初期データ（Event、Entry Ticket Offering、Goods（Inventoryを含む）、Karaoke Sales Configuration、Exclusive Scope、Karaoke Slot）が、専用の運用コマンドだけで、migration jobの `app_migrator` により、schema readiness checkの後・API deployの前に投入される。入力は環境別のprotected Environment Secretから渡り、実値がsource・log・artifact・release evidenceに出ない。対象ごとに0件のときだけ作り、入力で保留（`null`）した対象は作らずに `DEFERRED` を出力し、再実行で行が増えず、Offering・Goods・Karaoke Sales Configurationは `SUSPENDED`、Goods Inventoryは在庫0、Karaoke Slotは `AVAILABLE` で作られ、`FAILED` と `UNKNOWN_RESULT` ではdeploymentが停止し、結果不明の場合は再実行で再照合できる（`INF-SEED-001〜006`）。
57. `LIST_CURSOR_HMAC_KEY` がAPI serviceだけに配置され、他serviceやClientへ出ず、他のSecretと共有されず、他のSecretから導出されない。鍵またはversionの欠落・形式不正でAPI readinessがfalseになり、署名しないcursorへfallbackしない（`INF-SEC-007`）。
58. 旧artifactのreadinessが、後続releaseのmigrationが `INF-HLT-006` 4の許容範囲にある場合はReadyになり、`INF-HLT-006` の1〜4を満たさない場合（後方互換な変更であってもrequired要素の削除・属性の変更に当たるもの（既存CHECKの緩和を含む）、required tableへのNOT NULLでdefault等のない追加列、journalの先頭の不一致・不足、journalが同じ長さでの追加object）はReadyにならない。`SPEC-170` §22 項目9のTestがG2でPassする。
59. Railwayの各Canonical Environment（`test` はRailway environmentを置く場合だけ。置かない場合は§74.1のCIのephemeral services）が§14の表のRailway environmentに置かれ、`APP_ENV` がCanonical Environment名である。SecretがShared Variablesになく、PR environmentsが無効で、CI/CDのRailway credentialは対象environmentに限定したproject tokenだけであり、Account token・Workspace tokenがCI/CD・GitHub Secret・runtimeにない。複製したenvironmentは、最初のdeployの前に `INF-RWY-009` の1〜3を、利用を始める前に4を満たしている（`INF-RWY-006〜009`）。
60. `STRIPE_RECEIPT_ALLOWED_HOSTS` がAPI serviceだけに置かれ、Environment別の正規形のhost名のJSON配列である。未設定は空集合で全Orderの `receipt` が `null` になり、値があって不正ならAPI readinessがfalseになる（`INF-PRV-004`）。
61. `STRIPE_WEBHOOK_SECRET`（必須）と `STRIPE_WEBHOOK_SECRET_PREVIOUS`（任意）がAPI serviceだけに置かれ、Environment別である。currentの未設定・空文字列と、previousがcurrentと同じ値の場合にAPI readinessがfalseになる。previousの未設定・空文字列は重なりなしとして起動する。previousの受付の期間は §29 の手順で守り、APIは時刻で判定しない（`INF-PRV-005`）。
62. ZeptoMailのSend Mail tokenがEmail Workerだけに、Webhook Authentication Key（current / previous）と `EXPECTED_ZEPTOMAIL_MAILAGENT_KEY` がAPI serviceだけに置かれ、EnvironmentごとにBusiness Notification用とNeon Auth SMTP用のAgentが分かれている。Authentication Keyの併用はAgentの鍵を変えてから24時間で（§29 の手順2〜4は続けて行う）、key漏えい時を除き、Agentの鍵を変えてから24時間が経つまでoldを削除していない（§29、§31、`UCR-120-001`）。

---

# Part XXII — Upstream Change Requests

## 81. 上流仕様変更要求

`UCR-140-003` により本書が受けた変更は §14、§16、§17.1〜§17.2、§26、§28.1〜§28.2、§40、§74.1、§77 に反映済みである。`UCR-RELSCOPE-001`（`SPEC-200 §48`）により本書が受けた変更は §44 に反映済みである。本書が起票する要求は次の8件である。

### UCR-180-001 — INCORPORATED

- **対象:** SPEC-180（deploy手順、DB principal、Secretの置き場）。`SPEC-100`（初期行の不変条件）、`SPEC-160`（Audit）、`SPEC-170`、`SPEC-200` に及ぶ。
- **現在の仕様:** `SPEC-110 §46` はEventを参照と更新だけ、`§48.1` はEntry Ticket Offeringを一覧・詳細・更新だけとし、作成のOperationがない。`SPEC-100 §13.1`、`§15.1` は列と制約のみを定める。`SPEC-110` `API-RLC-007` は「Eventは1件だけ」を前提にするが、件数の定めと制約は `SPEC-030`・`SPEC-100` にない。`SPEC-150 §20` は初期Administratorのbootstrapだけをout-of-bandと定め、本書 §70 のbreak-glass対象にも初期データは含まれない。空のDB（staging・本番）にEventとEntry Ticket Offeringの最初の行を作る方法が、どの仕様にもない。
- **要求する変更:**
  1. 投入の方法は、専用の運用コマンドとする。migrationにも管理APIにも含めない。コマンドは migration job の一部として、`app_migrator` で、schema readiness checkの後・API deployの前に実行する（本書 §45）。
  2. 環境ごとの値は、環境別のprotected Environment Secretから渡す。リポジトリには合成値の見本だけを置く。
  3. 対象が0件のときだけ作り、既存の行を上書きしない。全体を1つのtransactionで行い、再実行しても行を増やさない。
  4. Entry Ticket Offeringは `SUSPENDED` で作る。販売の開始は既存の `API-ADM-ENT-SALES-003` で行う。
  5. 実行をAudit Eventとして、投入と同じtransactionで記録する。
  6. 対象はEventとEntry Ticket Offeringの2つとする。Goods・Karaoke Sales Configuration・Exclusive Scopeは含めず、対象を表で列挙して、後から行を足せる形にする。
- **理由:** 実装者が推測で投入手段を作ると、後で仕様と食い違う（`SPEC-000 §15.1`）。migrationに実値を入れるとファイルが不変で後から直せず、公開前の会場・価格がリポジトリの履歴に残る。管理APIの追加はOperation・Capability・Rate Limit class・Audit・Testの追加で仕様の変更が最も大きく、1回だけの操作に常設のAPIを残す。運用コマンドは、`SPEC-150 §20` の「通常APIの外の投入」と本書のmigration jobの前例に最も近く、新しいOperation・Capability・状態・DB roleを必要としない。
- **変更しない場合の影響:** staging・本番の公開API（`API-PUB-001`、`API-PUB-005`）が返す行がなく、stagingの結合確認（公開ページが実APIを使う）ができない。実装者が実値をリポジトリに置く、または手作業のSQLで投入する危険がある。
- **影響を受ける可能性がある仕様書:** SPEC-100、SPEC-110（`API-RLC-007` の前提の参照のみ）、SPEC-150（`§20` の参照のみ）、SPEC-160、SPEC-170、SPEC-200。
- **反映先:** 本書 §26（Secret reader matrix）、§45.1・§45.2（手順への追加）、§45.3（`INF-SEED-001〜006`）、§76、§77、§78、§80 項目56。`SPEC-100` v2.4.0 §13.5（`DB-SEED-001〜007`）、`SPEC-160` v2.3.0（§19.1、§20、§35、§37、`OBS-AUD-014`）、`SPEC-170` v2.6.0 §22.1（`TST-SEED-001〜006`）、`SPEC-200` v3.1.0（`ACC-INF-023`、`ACC-GEN-032`）。現在の契約は本文を正とし、本記録は経緯である。新しい列・制約・Operation・Capability・状態・DB roleは追加していない。
- **決定（利用者）:** 投入は専用の運用コマンド、値は環境別のprotected Environment Secret、冪等は「対象が0件のときだけ作る」、Auditは残す、Offeringは `SUSPENDED` 固定、実行はmigration jobの `app_migrator`、対象はEventとEntry Ticket Offeringのみ。

### UCR-180-002 — INCORPORATED

- **Status:** `INCORPORATED`（本改訂 v2.5.0、`SPEC-110` v2.11.0、`SPEC-140` v2.5.0、`SPEC-190` v2.3.0）。現在の契約は本文を正とし、本記録は経緯である。
- **対象:** SPEC-180（§26、§28.3、§40）。`SPEC-110` §12、`SPEC-140` §44 / §45 / §85、`SPEC-190` §24 に及ぶ。
- **現在の仕様（改訂前）:** `SPEC-110` §12 と §48.3 は、Owner / Admin listのcursorをsort key + Public Referenceからserver-signedにencodeし、sort mode・filterの変更時に破棄すると定める。しかし署名に使う鍵の変数名・置き場所・version・rotation・startup validationは、本書の§26 reader matrix、§27〜§28.2、§40 readinessのいずれにもない。`SPEC-140` §44 は汎用の「Application signing/encryption key｜その用途のserver component only」だけで、§45は「application signing keys」を環境別とするだけである。`SPEC-190` `DEV-INF-001` はSecret store / reader matrixの変更をfeature taskで行うことを禁じる。不正なcursorに対する応答も明記されていない。
- **要求する変更:**
  1. cursor署名専用のSecret `LIST_CURSOR_HMAC_KEY`（Railway Sealed Variable、32 byte、Environment別。値はpadding付きの標準base64の44文字）と、non-secretの `LIST_CURSOR_HMAC_KEY_VERSION` を置く（§28.3）。
  2. readerはAPI serviceだけとする（§26）。
  3. routine rotationは180日以内とし、graceを設けない。旧versionのcursorは `400` とし、Clientは先頭pageから取り直す。鍵をrotationするdeployの途中に新旧のreplicaが並行して応答する間の一時的な `400` は許容する。
  4. cursorに鍵versionを含める。署名は少なくともOperation ID・sort mode・filterに結び付け、`limit` には結び付けない。
  5. 鍵・versionの欠落・形式不正はReady=falseとし、署名しないcursor、他のSecretの流用・導出へのfallbackを禁止する（`INF-SEC-007`、§40）。
  6. 不正なcursorは `400 VALIDATION_FAILED`（`details: null`）とし、cursorを無視して先頭pageを返さない（`SPEC-110` `API-QRY-005`）。
  7. Secretの分類とSecurity Configuration validation（`SPEC-140` §44 / §45 / §85）、named secret（`SPEC-190` §24）に加える。
- **理由:** 実装者が鍵の名前・置き場所・rotationを推測で決めると、reader matrixとreadinessが実装と食い違う（`SPEC-000 §15.1`、`DEV-INF-001`）。既存の鍵の流用は用途の分離（`SPEC-140` §44、`SEC-KEY-003`）に反し、rate limitや相関の鍵のrotationでcursorが無効になる。cursorは再取得で作り直せるため、古い鍵を受け付ける期間とそのための変数を増やす利点は小さい。
- **変更しない場合の影響:** 一覧のOperation（`API-ORD-001`、`API-TKT-001`、`API-ADM-*-001` 等）がcursorを発行できず、routeを登録できない。実装が独自の鍵・変数を足す、または既存の鍵を流用する危険がある。readinessで鍵の欠落を検出できない。
- **影響を受ける可能性がある仕様書:** SPEC-110、SPEC-140、SPEC-190。SPEC-170とSPEC-200は、読んだうえで変更不要と判断した（`SPEC-170` §46、`SPEC-200` `ACC-SEC-006` / `ACC-SEC-010` / `ACC-SEC-012` / `ACC-INF-005` の汎用の基準が対象に含み、`ACC-GEN-004` によりUCRの反映状況はOwner本文で確認する）。
- **反映先:** 本書 §26、§28.3（`INF-SEC-007`）、§40、§78、§80 項目57。`SPEC-110` v2.11.0 §12（`API-QRY-005`）・§48.3・§61 項目48・§66。`SPEC-140` v2.5.0 §44・§45・§85・§101.6。`SPEC-190` v2.3.0 §24。新しいState・Operation・Capability・error code・DB roleは追加していない。
- **決定（利用者、2026-11-20）:** 専用の `LIST_CURSOR_HMAC_KEY` / `LIST_CURSOR_HMAC_KEY_VERSION`、graceなし（rotationのdeploy中の一時的な `400` を許容する）、cursorに鍵versionを含める、署名は少なくともOperation ID・sort mode・filterに結び付けて `limit` には結び付けない、UCRは本件1本にまとめる、不正なcursorの応答を `SPEC-110` §12 に明記する。鍵の値の符号化（padding付きの標準base64、canonicalでない値は形式不正）は、PR #75 のレビューの指摘を受けた利用者の指示により §28.3 に明記した（形式不正の判定を実装ごとに変えないため）。

### UCR-180-003 — INCORPORATED

- **Status:** `INCORPORATED`（本改訂 v2.6.0、`SPEC-170` v2.8.0）。現在の契約は本文を正とし、本記録は経緯である。
- **対象:** SPEC-180 §20、§40（Common 7）。§45.1・§45.2、§50、§51、§74、§78、§80 に及ぶ。`SPEC-170` §22 に関連する。
- **現在の仕様（改訂前）:** §20 は「Readinessは次をexactに確認する」とし、その一項目を「required migration version/hash matches release manifest」とする。§40 Common 7 は「release-required migration hash / schema version present」とする。§45.2 は手順5で expand-only / backward-compatible migration を実行し、手順8〜10で API・Worker をdeployするため、その間は旧artifactが新しいschemaの上で稼働する。§47 `INF-DEP-005` は旧applicationがschema-compatibleなら継続するとし、§50 は backward-compatible expand schemaを残したままapplication rollbackするとし、`INF-RBK-002` はcurrent schemaを読めないartifactへのrollbackを禁止し、§51 はprevious worker digestがcurrent schemaとcompatibleならworkerだけrollbackするとする。§41 により、rollbackを含む新しいdeploymentはreadinessが2xxを返すまでactiveにならない。§20の「exact」を「DBのschemaとmigration journalの全体がartifactと完全に一致する」と読むか、「artifactが必要とする要素がexactに存在する」と読むかが本文から決まらない。`SPEC-150` `REL-DB-012` は「required schema / constraint / extensionが欠ける場合」にReadyにしないとだけ定める。
- **要求する変更:**
  1. readinessのmigration / schemaの確認の基準を、artifactが同梱したmigration setとrequired catalogとする（新Rule `INF-HLT-006`。§40）。
  2. migration journalは、同梱した各migrationのversion / source hashがjournalの先頭に順に一致することを要求する。同梱setより後の行は許容する。journalが同梱setより短い場合、先頭が食い違う場合、途中に行が挟まる場合、hashが違う場合はReadyにしない。
  3. catalogは、journalが同梱setと同じ長さなら完全一致を要求する。journalが長い場合は、required catalogの各要素が同一の定義で存在することを要求し、追加のobjectを許容する。required制約の検証状態がfalseからtrueへ変わったこと（`VALIDATE CONSTRAINT`）は同一とみなす。required tableへの追加列がNOT NULLでdefault・identity・generatedを持たない場合はReadyにしない。required要素の削除・属性の変更（required列への `SET NOT NULL` を含む）はReadyにしない。
  4. 権限・role・Directory・extension・timezone・PostgreSQL major・environment markerの確認と、artifact自身のmigration set hashとrelease manifestの一致（§44）は従来どおりとする。
  5. §20・§40 Common 7の文言を上記に合わせて明確化し、§45.1・§45.2（注記）、§50 `INF-RBK-002`、§51 から `INF-HLT-006` を参照する。後続releaseのmigrationがrequired要素を変える場合は、旧artifactがその間Readyにならず、rollback対象にならないことを明記する。`INF-HLT-006` の1〜4を満たさないartifactはrollback対象にしない。1〜4を満たすことはrollbackの必要条件であり、expandが旧artifactの書き込みを拒否しないことはmigration reviewで確認する。
  6. §74 G2、§78、§80 に対応する確認・trace・受入項目を加え、`SPEC-170` §22 にMigration Testの項目を加える。
  7. journalとcatalogを同じDB状態から読んだ結果だけで判定する。journal・catalog・journalの順に、明示的なtransactionの外の別々の文として読み、2回のjournalが一致したときだけ判定に使う。各読み取りには接続の `lock_timeout`（`SPEC-150` §9 の1秒）をそのまま適用し、journalの不一致とlock待ちの中断（`55P03`）は、`SPEC-150` §11 の `55P03` 行のretry budget（4 attempts、最大5秒）の範囲で読み直す。得られなければその検査ではReadyにしない。
  8. 旧artifactが `503` になる時点（COMMITの後の状態を観測した検査の結果が反映された時点。`INF-HLT-005` の90秒の失効との関係）を§45.2に明記し、既知の制約（後続migrationが許容範囲を外れる場合、transactionの外で実行するmigration step、lockを長く保持するmigration、Commonの他の確認が変わる場合）と、journalの行を伴わないDDLの検出範囲を `INF-HLT-006` に明記する。`SPEC-170` §22 項目9に読み取りの間のCOMMIT・COMMITの遅延・分離レベルの各Caseを加え、`TST-DB-002` にreadiness用の接続に限る例外を加える。
- **理由:** §20を完全一致と読むと、§45.2の手順5〜10で旧API・Workerが必ずNot Readyになり、§47 `INF-DEP-005`、§50、§51、`INF-RBK-002`、§80 項目37（rollbackがschema backward compatibilityを検証する）が成立しない。後続のmigrationが表とjournalの行を足すたびに旧artifactへのrollbackが不可能になり、§46 contract実行条件2（旧artifactへのrollbackの要否の確認）の前提も失われる。判定をartifactが必要とする要素に限れば、required要素の欠落・変更（`REL-DB-012`）は引き続きfail closedで検出でき、rollbackの可否がreadinessで機械的に決まる（§41のhealthcheckが互換の確認として働く）。新しいState・API・Capability・schema・DB role・metadataを必要としない。
- **変更しない場合の影響:** staging・Productionでexpand migrationを適用してから新artifactがReadyになるまで、旧API・旧Workerのreadinessが `503` を返す。expandの適用後は旧artifactへのapplication / worker rollbackがreadinessで常に拒否され、forward-fixしか選べない。実装者が§20と§40のどちらかを独自に選ぶと、readinessの判定が実装ごとに分かれる。
- **影響を受ける可能性がある仕様書:** SPEC-170（§22。変更した）。SPEC-200、SPEC-150、SPEC-100、SPEC-190は、読んだうえで変更不要と判断した（`SPEC-200` `ACC-DB-011` / `ACC-DB-012` / `ACC-INF-007` / `ACC-INF-008` / `ACC-INF-020` / `ACC-INF-022` の汎用の基準がCurrentの `INF-HLT-006` を含む。`SPEC-150` `REL-DB-012`、`SPEC-100` §60、`SPEC-190` `DEV-DB-014` は参照のみ）。
- **反映先:** 本書 §20、§40（Common 7、`INF-HLT-006` の判定・読み取りの規定・既知の制約）、§45.2（§45.1にも及ぶ注記と手順17）、§50（`INF-RBK-002`）、§51、§74、§78、§80 項目10・58。`SPEC-170` v2.8.0 §16（`TST-DB-002`）・§22 項目9・§78。新しいState・Operation・Capability・error code・DB role・schema・readiness failure名は追加していない。
- **決定（利用者、2026-11-20）:** 方式は前方一致と包含（journalが同梱setより長いときだけ包含、同じ長さなら完全一致）、required tableへのNOT NULLでdefault等のない追加列はReadyにしない、後続releaseのmigrationがrequired要素を変える場合（既存CHECKの定義の変更を含む）に、旧artifactが§45.2の手順5〜10の間Readyにならず、rollback対象にならないことは受け入れて本文に明記する、required制約の `VALIDATE CONSTRAINT`（検証状態のfalseからtrue）は同一とみなし、required列への `SET NOT NULL` はReadyにしない、transactionの外で実行するmigration stepの扱いは既知の制約として記し、導入時に決める、先行するjournal行の数に上限を設けない、failure名は既存のものを使う、`SPEC-170` §22に項目を加える、直前のreleaseの実artifactによる確認は今回はG2に入れない、`SPEC-200`・`SPEC-150`・`SPEC-100`・`SPEC-190` は変更しない。本改訂の効果は改訂後にbuildしたartifactにだけ及ぶため、本改訂を実装したreleaseを、次の新しいmigrationを含むreleaseより先にstaging・Productionへ出す（この順序は移行期の一度だけの制約であり、本文には置かず、実装のWork PlanとPull Requestで管理する）。要求する変更の7・8は、上記の方式の中の技術的な詳細として、Pull Request #78のレビュー（読み取りの間のCOMMIT、分離レベル、DDLのlock待ち、`503` の時点）への対応で定め、利用者がその修正を承認した（2026-11-20）。

### UCR-180-004 — INCORPORATED

- **Status:** `INCORPORATED`（本改訂 v2.7.0）。現在の契約は本文を正とし、本記録は経緯である。
- **対象:** SPEC-180 §28.3（`LIST_CURSOR_HMAC_KEY_VERSION` の表、rotation、`INF-SEC-007`）。`SPEC-110` §12 `API-QRY-005` に関連する。
- **現在の仕様（改訂前）:** §28.3 の表は `LIST_CURSOR_HMAC_KEY_VERSION` を「non-secret integer（1以上）」とし、`INF-SEC-007` は形式不正の一つを「versionが正の整数でない」とするだけである。上限と表記（10進数、先頭の0・符号・空白の扱い）がない。そのため、`202611211530` のような値や `01`・`+1` が仕様上有効かどうかが本文から決まらず、実装ごとに起動の成否が分かれる。cursorに入れたversionの表現と検証の範囲も、実装が独自に決めることになる。
- **要求する変更:**
  1. `LIST_CURSOR_HMAC_KEY_VERSION` の許容範囲を1以上2147483647以下とする（§28.3 の表）。
  2. 値は10進数の正規形とし、正規表現 `^[1-9][0-9]*$` に一致し、かつ2147483647以下の場合だけ有効とする。先頭の0、符号（`+` / `-`）、空白、小数点、指数表記を含む値は形式不正とする。
  3. 範囲外と非正規形を `INF-SEC-007` の形式不正に列挙し、startup security configuration failureとしてAPIをReadyにしない（既存の `INF-HLT-002`、§40）。
  4. rotationで新しいversionを上表の範囲に収めることを §28.3 に明記する。
  5. 範囲外のversionを持つcursorは、現在のversionと一致しないため、既存の `SPEC-110` `API-QRY-005` のとおり `400 VALIDATION_FAILED`（`details: null`）になることを `INF-SEC-007` に明記する。新しい状態・API・error codeは作らない。
- **理由:** 上限と表記がないと、同じ値で起動するかどうかが実装ごとに変わる（`SPEC-000 §15.1`）。上限を2147483647（符号付き32 bit整数の最大値）とすれば、言語・libraryを問わず通常の整数型で精度を失わずに扱え、既存のcursor codec（`apps/api/src/api/pagination.ts`）の範囲とも一致する。versionは1などの小さい値から始め、rotationごとに1ずつ増やす運用を想定する。rotationは180日以内に1回であり、この運用では上限に達することは実質的にない。上限の近くから始めた場合は加算の余地がなくなるが、本件は初期値を規則として定めず、上記の運用を前提とする。日時を埋め込んだ値（`202611211530` 等）は上限を超えるため使えないが、versionの用途は鍵の識別だけであり、日時を表す必要はない。表記を正規形に限るのは、`01` と `1` のように別の文字列が同じversionを表すことを防ぎ、Secret storeに設定した値とcursorに入るversionの対応を一意にするためである。実装の範囲を広げる案（任意精度の整数など）は、cursorの表現とcodecの変更を要し、利点が小さいため採らない。
- **変更しない場合の影響:** 仕様上は有効に読める値（`202611211530`、`01` 等）でAPIが起動しない、または実装によって起動する。レビューで仕様と実装の食い違いとして扱われ、`INF-SEC-007` の形式不正の判定が実装ごとに分かれる。
- **影響を受ける可能性がある仕様書:** SPEC-110、SPEC-140、SPEC-190。いずれも読んだうえで変更不要と判断した（`SPEC-110` `API-QRY-005` は現在のversionと異なるcursorを `400` とする既存の規則で範囲外のversionを含む。`SPEC-140` §85 と `SPEC-190` §24 は `INF-SEC-007` と変数名を参照するだけである）。SPEC-170とSPEC-200は変更しない。versionの形式不正でAPIがReadyにならないことは、本書 §80 項目57（鍵またはversionの形式不正でreadinessがfalse）と、Currentのreadiness契約を参照する `SPEC-200` `ACC-INF-008` が受入の基準として含む。
- **反映先:** 本書 §28.3（表、rotation、`INF-SEC-007`）。新しいState・Operation・Capability・error code・DB role・変数は追加していない。`RATE_LIMIT_HMAC_KEY_VERSION`（§28.1・§28.2）と `OBS_CORRELATION_HMAC_KEY_VERSION`（§28）には本件を及ぼしていない。
- **決定（利用者、2026-11-21）:** 上限を仕様に明記し、実装の上限を広げる案は採らない。許容範囲は1〜2147483647、表記は10進数の正規形（`^[1-9][0-9]*$` かつ2147483647以下）とし、先頭の0・符号・空白・小数点・指数表記は形式不正とする。対象は `LIST_CURSOR_HMAC_KEY_VERSION` だけとする。Pull Request #82 のレビュー（versionの上限が仕様にない）への対応として決めた。本改訂の版はMINOR（v2.7.0）とした。受け付ける値を狭めるが、既存実装と他の仕様書に再解釈を要求しない（`SPEC-000 §7.1`）ためであり、受け付ける値を狭めた `UCR-030-001`（`SPEC-030` v2.2.0）の前例と揃える（利用者、2026-11-22。Pull Request #88 のレビューへの対応）。

### UCR-180-005 — INCORPORATED

- **Status:** `INCORPORATED`（本改訂 v2.8.0、`SPEC-200` v3.3.0、`SPEC-140` v2.5.1、`SPEC-170` v2.9.2）。現在の契約は本文を正とし、本記録は経緯である。
- **対象:** SPEC-180（§4、§8、§8.1、§10、§14、§16、§17.1、§25、§68、§69）。`SPEC-200` §28、`SPEC-140` §101.4、`SPEC-170` §18.1 に及ぶ。
- **現在の仕様（改訂前）:** §14 は「Canonical Environmentごとに別Railway projectを使用する」とし、§8.1 のRailwayの列は各Environmentをdedicated project、`INF-RLS-001` は「各Canonical EnvironmentのRailway project」、§68 は「Railway Production project deployのみ」とし、Production deployをすべてGitHub Actions deployment identityに限る。§10 の `INF-RWY-001` は「Railway Production `api` service」とする。`INF-ENV-002` と§80 項目3はRailwayの分け方を定めず、§80 項目49は「各Environmentに `rate-limit-redis`」とする。§69 はRailwayのmember・variableの変更・画面からのdeployを定めない。`SPEC-200` §28 は「4環境別project」の検証を求め、`SPEC-140` §101.4 の記録は「各環境のRailway project」にstoreを置くとする。
- **要求する変更:**
  1. Railwayは1つのprojectの中で、Canonical EnvironmentごとにRailway environmentを使う（§14 の対応表。`development` はRailway environment `dev`、`test` はCIのephemeral services）。
  2. Railway environment名は `INF-ENV-001` の対象外とし、`APP_ENV` はCanonical Environment名のままとする（`INF-RWY-006`）。
  3. SecretをShared Variablesに置かず、別のenvironmentの値を参照・コピーしない（`INF-ENV-002`、`INF-RWY-006`）。
  4. PR environmentsを無効にする（`INF-RWY-007`）。
  5. CI/CDのRailway credentialは、environmentに限定したproject tokenだけとする（`INF-RWY-008`、§68）。
  6. 環境の複製の手順を定める（`INF-RWY-009`）。
  7. 人の権限の補い方を定める（§69）。
  8. Neon・Cloudflare Pages・Stripe・Resend・observabilityの分け方は変えない。
- **理由:** 利用者がRailwayの1つのprojectの中にenvironment `dev`・`staging`・`production` を作り、今の契約planで実現できる方法としてこの方式を選んだ（`SPEC-000 §8` の1）。Railwayのenvironmentは、service・variable・deploymentの変更をenvironmentに閉じ、private networkをenvironmentごとに分け、Sealed Variablesを複製・PR environmentへ写さず、project tokenを1つのenvironmentに限定できる（§82）。このため、Secret・network・deploy credentialの分離はenvironment単位で保てる。一方、environment単位の人の権限（Restricted environment）はEnterprise / committed spend planに限られ、protected environmentは公式資料に記載がなく前提にしない（§82）。このため、§69 のmemberの最小化と、§42 のGitHub protected Environmentによる承認で補う。Cloudflare Pages（§12）は1 project内のEnvironment Variable scopeだけで環境を分けることを禁じるが、Railwayのenvironmentはvariableだけでなくservice・network・deploymentを分けるため、同じ理由は当てはまらない。
- **変更しない場合の影響:** 利用者の決定（今の契約planで1つのRailway projectとする）と仕様が食い違ったまま、デプロイCIとstagingの外部事実の確認（§17.2）が、仕様と食い違う構成で進む。実装者がproject token・Shared Variables・PR environmentsの扱いを推測で決めると、environmentをまたぐcredentialやSecretの共有が生じうる。
- **影響を受ける可能性がある仕様書:** SPEC-200（§28 の検証内容の文を変更した）、SPEC-140（§101.4 の記録に注記した）、SPEC-170（`TC-STACK-010` を明確化した）。SPEC-010（§8.1.1 の「4環境は別project」はNeonの記述）、SPEC-190（`DEV-INF-001`）、SPEC-150、SPEC-160は、読んだうえで変更不要と判断した。
- **反映先:** 本書 §4、§8（`INF-ENV-002`）、§8.1、§10（`INF-RWY-001`）、§14（`INF-RWY-006〜009`）、§16、§17.1（`INF-RLS-001`）、§25、§68、§69、§78、§80 項目3・49・50・59、§82。`SPEC-200` v3.3.0 §28、`SPEC-140` v2.5.1 §101.4、`SPEC-170` v2.9.2 §18.1。新しいState・Operation・Capability・error code・DB role・環境変数は追加していない。
- **決定（利用者、2026-11-22）:** RailwayはRailway project `off-r39x` の中のenvironment `dev`・`staging`・`production` で運用する。ほかのProviderの分け方は変えない。Railway environment名 `dev` は対応表で吸収し、`APP_ENV=development` のままとする。`test` は今はRailway environmentを置かず、CIのephemeral servicesだけとする。権限は上記の要求する変更3〜7で補う。人が画面またはCLIで行う、Railwayのproduction environmentのvariableの変更（§42の承認を経たProduction deployment jobによる設定を除く）、Secret rotationの手順に伴う稼働中と同じimage digestの再deploy、release evidenceに記録されたimage digestへのrollbackは、project-owner（またはapproved infrastructure operator）だけが行ってよく（deployはRailwayの画面から）、運用記録に残す（release evidenceには含めない）。`test` のCIのRedis service containerには、Railway固有の条件（`INF-RLS-002`・`INF-RLS-005`、§80 項目49・50）を適用しない。複製はproduction以外を複製元とする場合に限って許す（作成済みの3つのenvironmentは複製で作っていない）。版はMINOR（v2.8.0）とした。Railwayのprojectの分け方に依存する実装がまだなく、`APP_ENV` の値も変わらず、既存実装と他の仕様書に大きな再解釈を要求しない（`SPEC-000 §7.1`）ためである。

### UCR-180-007 — INCORPORATED

- **Status:** `INCORPORATED`（本改訂 v2.9.0、`SPEC-100` v2.6.0、`SPEC-090` v1.1.0、`SPEC-160` v2.4.0、`SPEC-170` v2.10.0、`SPEC-200` v3.4.0）。現在の契約は本文を正とし、本記録は経緯である。
- **対象:** SPEC-180（§45.3 `INF-SEED-002〜006`、§76、§78、§80 項目56）。`SPEC-100` §13.5（`DB-SEED-001〜005`、`DB-SEED-007`）・§48、`SPEC-090` §8.1 `KRK-GEN-001`・§8.5 `KRK-GEN-009`、`SPEC-160` §20・§35・§37・`OBS-AUD-014`、`SPEC-170` §22.1 `TST-SEED-001〜006`、`SPEC-200` `ACC-INF-023`・`ACC-GEN-032` に及ぶ。
- **現在の仕様（改訂前）:** `SPEC-100 §13.5` は初期データの対象をEventとEntry Ticket Offeringに限り、Goods・Karaoke Sales Configuration・Exclusive Scopeを明示的に対象外とする。`SPEC-110` には、Goods（`API-ADM-GDS-001〜005`）・Karaoke Sales Configuration（`API-ADM-KRK-SALES-001〜003`）・Exclusive Scope（`API-ADM-KRK-010〜011`）の作成Operationがない。Karaoke Slotの作成（`API-ADM-KRK-003`）はあるが、`UCR-RELSCOPE-001`（`SPEC-200 §48`）の決定時点の一覧では今回のreleaseでmountしない。`SPEC-090` `KRK-GEN-001` はSlot生成をAdministratorの `karaoke_slots.manage` に接続するoperationに限る。このため、Goods・Karaokeを簡易スコープ内とするreleaseで、これらの最初の行を作る方法がどの仕様にもない。`SPEC-160 §20` の `target_type` に、Karaoke Sales ConfigurationとExclusive Scopeの値がない。
- **要求する変更:**
  1. `SPEC-100 §13.5` の対象表に、Goods（Goods 1件ごとにInventoryを1行。`DB-GDS-001`）、Karaoke Sales Configuration、Exclusive Scope、Karaoke Slotを加える。対象ごとに独立に判定し、Goods・Exclusive Scopeは入力の件数（1件以上）、Karaoke Sales Configurationは1件（2件以上あればコマンドを失敗させる）、Karaoke Slotは同じ実行で作るExclusive Scopeに対してだけ作る。当該EventにSlotが0件の既存のExclusive Scopeがあれば、コマンドを失敗させる（`DB-SEED-001`）。
  2. 入力の検証は、DBのCHECKと同じ条件だけとする。`currency` は入力で受け取り、Exclusive Scopeの `sort_order` は必須とする（`DB-SEED-003`）。
  3. Goods・Karaoke Sales Configurationは `SUSPENDED`、Goods Inventoryは在庫0（`saleable_capacity = 0`）、Karaoke Slotは `AVAILABLE` で作る。Slotの3時刻は `SPEC-090 §8.2` の標準algorithm、`generation_cause_key` は投入コマンドの実行の `operation_execution_id` とする（`DB-SEED-004`、§13.5の表）。
  4. Karaoke Slotの入力は、全Scopeに共通のwindowの配列とする。window `window_start < window_end`、各windowが候補を1件以上作ること、異なるwindowの候補のOccupancy Intervalが重ならないこと（接するのは可）、1回の実行で作るSlotが1,000件以下であることをコマンドで検証し、排他制約を最後の防御とする（`DB-SEED-003`）。
  5. 入力のtop-level keyを `event`、`entry_ticket_offerings`、`goods`、`karaoke` の4つとし、常に必須とする。`goods` と `karaoke` は値に `null`（保留）を書け、保留の対象は0件でも作らない（Karaokeは販売設定・Scope・Slotをまとめて保留する）。対象ごとの状態 `CREATED` / `EXISTING` / `DEFERRED` を出力する（`DB-SEED-001`、`DB-SEED-003`、本書 `INF-SEED-004`・`INF-SEED-005`）。
  6. Auditは、Goods（Inventoryを含めて1件）、Karaoke Sales Configuration、Exclusive Scope、Karaoke Slotの行ごととし、`SPEC-160 §20` に `KARAOKE_SALES_CONFIGURATION` と `KARAOKE_EXCLUSIVE_SCOPE` を加える（`SPEC-160` `OBS-AUD-014`）。
  7. `SPEC-090` `KRK-GEN-001` に、初期データの投入コマンドによるSlotの生成を唯一の例外として加える。
  8. 本書 `INF-SEED-006` の対象に `API-PUB-006`・`API-PUB-008`・`API-PUB-010` を加え、`DEFERRED` の対象に対応する公開APIを除く。
- **理由:** プロジェクト所有者は、Goods・Karaokeの表を仕様どおりに作り、公開読取と購入可否の照会を提供し、販売は初期データで `SUSPENDED` にする方針を決めた（2026-11-13）。作成Operationがないentityの最初の行は、EventとOfferingと同じ運用コマンドで作るのが `UCR-180-001` の前例に最も近く、管理APIという新しい攻撃面を足さない。Slotの作成Operation（`API-ADM-KRK-003`）をmountすると、Administratorの認証・`karaoke_slots.manage`・Idempotency-Key・Rate Limit・Audit・管理画面の作業がまとめて必要になる。販売の可否が未確定のGoodsと、日程が未確定のKaraokeを、他の変更のdeployを止めずに待てるよう、入力で明示的に保留できるようにした。保留をkeyの省略で表すと、作り忘れが `NOOP` に見えるため、keyは常に必須とし、値の `null` で表す。在庫を0とするのは、販売停止が誤って解除されても売れないようにするためである。
- **変更しない場合の影響:** Goods・Karaokeの公開API（`API-PUB-006〜011`）がstaging・Productionで返す行がなく、Goodsが見える、Karaokeの枠が見えてすべて購入できない、という状態を作れない。Goodsの販売停止を初期データで固定する手段がなく、実装者が手作業のSQLやmigrationへのINSERTで補う危険がある（`INF-SEED-001` 違反）。
- **影響を受ける可能性がある仕様書:** SPEC-090、SPEC-100、SPEC-160、SPEC-170、SPEC-200（いずれも変更した）。SPEC-110（作成Operationを追加しない。`API-PUB-READ-002` は `DB-SEED-001` を参照するだけ）、SPEC-130（管理画面のSlot生成を変えない）、SPEC-020（`FR-KRK-028`・`FR-ADM-010` はAdministratorが一括生成できることを求めるが、他の生成経路を禁じない）は、読んだうえで変更不要と判断した。
- **反映先:** 本書 §45.3（導入文、`INF-SEED-002〜006`）、§76、§78、§80 項目56。`SPEC-100` v2.6.0 §13.5（`DB-SEED-001〜005`、`DB-SEED-007`）・§48・§70、`SPEC-090` v1.1.0 §8.1（`KRK-GEN-001`）・§8.5（`KRK-GEN-009`）・§53、`SPEC-160` v2.4.0（§20、§35、§37、`OBS-AUD-014`、§60）、`SPEC-170` v2.10.0（§22.1 `TST-SEED-001〜006`、§78 項目56、UCRの一覧）、`SPEC-200` v3.4.0（§4.8、`ACC-INF-023`、`ACC-GEN-032`）。新しい列・制約・Index・Operation・Capability・Domain State・DB roleは追加していない。`target_type` の2値はAudit registry（`SPEC-160 §20`）への追加であり、DBのCHECKを伴わない。
- **決定（利用者、2026-11-24）:** 予約枠を初期データに含め、`SPEC-090` `KRK-GEN-001` に例外を書く（`API-ADM-KRK-003` はmountしない）。対象ごとに独立に判定し、Goods・Exclusive Scopeは1件以上、Karaoke Sales Configurationは1件（2件以上で `FAILED`）、Slotは同じ実行で作るScopeにだけ作る。Slotが0件の既存のScopeがある場合は、入力の値・`null` にかかわらずコマンドを失敗させ、deploymentを止める（Pull Request #98 のレビューの指摘を受けた利用者の決定、2026-11-25。この状態は本書の外の経路でしか生じず、Slotを補う案と、規則を足さない案は採らなかった）。検証はDBのCHECKと同じ条件だけとし、`currency` を `JPY` に固定せず、名前の空文字・Scope名の重複を拒否する規則は足さない。Goods・Karaoke Sales Configurationは `SUSPENDED`、在庫は0、Slotは `AVAILABLE`、`generation_cause_key` は実行の `operation_execution_id` とする。windowは全Scope共通の配列とし、重なりを禁止し、上限1,000件を本文に書く。4つのkeyは常に必須とし、`goods`・`karaoke` は `null` で保留でき、対象ごとの状態を出力する。Auditは、GoodsはInventoryを含めて1件、Scope・Slotは行ごととし、`target_type` を2つ加える。Productionでは本番の値がすべて確定するまで `goods`・`karaoke` を `null`（保留）とし、作成後に誤りが見つかった場合の訂正の手段（更新Operationのmount）は本改訂では決めない。`INF-SEED-006` の対象に `API-PUB-006`・`008`・`010` を加え、`DEFERRED` の対象を除く（`007`・`009`・`011` は加えない）。各仕様の版はMINORとした（`SPEC-000 §7.2`）。対象の追加と保留は規則の追加であり、Event・Offeringの作成の条件・固定値・Audit・結果の区分を変えない。入力のtop-level keyが4つとも必須になる点は入力の形の変更だが、改訂の時点でdeploy workflowは投入コマンドをまだ呼んでおらず、staging・Productionに既存の入力の運用がないため、既存実装と他の仕様書に大きな再解釈を要求しない（`SPEC-000 §7.1`）。Goods・Karaokeを含む最初のdeployより前に、staging・Productionの入力へ `goods` と `karaoke`（少なくとも `null`）を加える。

### UCR-180-008 — INCORPORATED

- **Status:** `INCORPORATED`（本改訂 v2.10.0、`SPEC-140` v2.7.0、`SPEC-110` v2.20.1）。現在の契約は本文を正とし、本記録は経緯である。
- **対象:** SPEC-180（§30.1 `INF-PRV-004`、§40、§80 項目60）。`SPEC-140` §52 `SEC-PAY-017`・§96、`SPEC-110` §31 `API-ORD-003` の `receipt` に及ぶ。
- **現在の仕様（改訂前）:** `SPEC-140` `SEC-PAY-017` は、Stripe receipt URLの表示に「configured `STRIPE_RECEIPT_ALLOWED_HOSTS` exact host allowlistに一致」を求めるが、本書にこの設定の定義がなかった。読むprocess、Secretか否か、値の形と正規化、不正な値・未設定の扱い、Environmentごとの値が決まっていなかった。照合の手順も、absolute `https`・userinfoなし・host一致・制御文字なしの列挙だけで、portの扱いと、URL parserが黙って取り除く・直す文字の扱いが決まっていなかった。
- **要求する変更:**
  1. `STRIPE_RECEIPT_ALLOWED_HOSTS` を、API serviceだけが読む環境別の公開設定（Secretではない）とする。
  2. 値は正規形のhost名のJSON配列とする。wildcard、IP literal、`localhost` 等、port・path等を含む要素、正規形でない要素は不正とし、重複は1つにまとめる。実hostは外部事実として本書に書かない（§13.2 `SPONSOR_IMAGE_ALLOWED_ORIGINS` の前例に揃える）。
  3. 未設定・空文字列は空集合とし、APIはReadyになり、`receipt` はすべて `null` とする。値があって不正なら、startup security configuration failureとしてAPIをReadyにしない（`INF-PRV-004`、§40）。
  4. `SPEC-140` `SEC-PAY-017` に照合の手順を書く。解析の前に文字列を検査して制御文字（`Cc`）・空白・`\` を含めば不一致、base URLなしで解析でき、scheme `https:`、username・password・portが空（URL parserが空へ正規化する既定の `:443` の明示は許可し、それ以外の明示portは不一致）、hostが許可集合の要素と完全に一致する場合だけ表示する。
  5. `SPEC-110` `API-ORD-003` の `receipt` が `{ "url": ... }` になる条件に `SEC-PAY-017` を満たすことを明記する。
- **理由:** `API-ORD-003` の実装（Pull Request #142）で、許可hostの設定が定義されておらず、URLが `https:` として解析できることしか確かめられなかった（同Pull Requestのレビューの指摘）。設定の形と未設定の扱いを実装者が独自に決めることになる（`SPEC-000` §15.1）。
- **変更しない場合の影響:** receipt URLがStripe以外のhostを指しても表示される、または実装ごとに設定の形・未設定の扱いが食い違う。誤設定がdeploy時に検知されず、領収書の表示が黙って失われる。
- **影響を受ける可能性がある仕様書:** SPEC-140、SPEC-110（いずれも変更した）。SPEC-100（`stripe_receipt_url` の列を変えない）、SPEC-170（`INF-PRV-*` と `SEC-PAY-*` のTest Caseはtraceabilityで割り当て、新しいTest group・gateを要しない）、SPEC-190（変更不要）は、読んだうえで変更不要と判断した。
- **反映先:** 本書 §30.1（`INF-PRV-004`）、§40、§80 項目60。`SPEC-140` v2.7.0 §52（`SEC-PAY-017`）・§96 項目8・§101.9、`SPEC-110` v2.20.1 §31（`API-ORD-003` の `receipt`）・§66。新しいState・Operation・Capability・error code・DB role・Secretは追加していない。追加した変数は公開設定の `STRIPE_RECEIPT_ALLOWED_HOSTS` だけである。
- **決定（利用者、2026-12-08）:** 未設定は空集合として起動する（前例どおり）。値があって不正なら起動を失敗させる（§13.2の前例はLogoだけを失敗させるが、receiptはAPIだけが読む設定であり、Railway deploy healthcheck（§41）でdeploy時に誤設定を検知できるため）。その他は本記録の案のとおり。
- **残作業:** 実装（`packages/config` の設定の解析、`API-ORD-003` の照合）とそのTestは、Pull Request #142 で行う。staging・Productionの値は、運営が各EnvironmentのStripe modeで確かめてから置く。

### UCR-120-001（SPEC-120起票）

- **Status:** `INCORPORATED`（`SPEC-120 v3.0.0`、`SPEC-180 v2.12.0`）。現在の契約は本文を正とし、本記録は経緯である。
- **内容:** Email ProviderをResendからZoho ZeptoMailに変えた（プロジェクト所有者の決定、2026-11-17）。設定を `ZEPTOMAIL_SEND_MAIL_TOKEN`、`ZEPTOMAIL_API_BASE_URL`、`ZEPTOMAIL_WEBHOOK_AUTH_KEY`、`ZEPTOMAIL_WEBHOOK_AUTH_KEY_PREVIOUS`、`EXPECTED_ZEPTOMAIL_MAILAGENT_KEY` にし、Webhookのpathを `/api/v1/webhooks/zeptomail` にした（利用者の決定、2026-12-09）。Send Mail tokenはEmail Workerだけに置き、Reconciliation WorkerとAPIには渡さない（Unknown Resultでは再送しないため。`SPEC-120` `EML-IDM-002`）。EnvironmentとBusiness Notification・Neon Auth SMTPの用途ごとにAgentを分ける。Authentication Keyの入れ替えは受信側でcurrent / previousを最大24時間併用する（M-6 ②）。版はMINORとした（`SPEC-000` §7.2。利用者の決定、2026-12-09）。
- **本書側反映:** §2、§3、§3.1、§5〜§9（§8.1の表を含む）、§13、§18.1、§26（Secret配置表）、§29、§31、§35、§39、§40、§49.2、§56.1、§58、§64.2、§66.2、§67、§75、§77、§79、§80 項目1・18・35・62、§82。
- **追記（dev への取り込み、2026-12-22）:** `UCR-180-009` が範囲外として残したEmail Webhookの秘密の重なりの変数は、本UCRの `ZEPTOMAIL_WEBHOOK_AUTH_KEY_PREVIOUS`（§29、§31）で定めた。§80 の本UCRの項目は、`UCR-180-009` が61を使ったため62とした。
- **追記（PR #165 のレビュー、2026-12-23）:** §33 のEmail Workerのclaimの対象を `READY` だけにした（`SPEC-120` §30）。
- **追記（PR #165 のレビュー、2026-12-23）:** §67 の手順8に、復元したDBのresult `PREPARED` のAttemptを `UNKNOWN` にすることと、Jobの `last_failure_class` を `RESTORE_UNVERIFIED` にすること（そのretryには `API-ADM-EML-004` の `restore_unsent_confirmed: true` が要る。利用者の決定、2026-12-23）を書いた（`SPEC-120` §25.2）。
- **追記（PR #165 のレビュー、2026-12-22）:** §29 と §80 項目62で、ZeptoMailの併用の24時間を手順4（Agentの鍵の変更）から数え、手順2〜4を続けて行うとした（`SPEC-140` §46.1）。
- **追記（PR #165 のレビュー、利用者の決定、2026-12-22）:** §67 の手順7・8と §80 項目35を、ZeptoMailを照会せず、Email Workerを止めたまま `CLOSED` 以外のJobを `BLOCKED` + Reviewにする手順に改めた（`SPEC-120` §25.2）。
- **追記（PR #166 のレビューによるspikeの記録の訂正、利用者の決定、2026-12-22）:** §29 の「24時間の併用で足りる」の根拠を、再配信が3回で終わることから、`ts` の許容（過去24時間）を超えた再配信はどちらの鍵でも受け付けないことに改めた。
- **追記（G-d10。利用者の決定、2026-12-21）:** ZeptoMailのProvider Result Lookup（Email Logs API）は使わないため、そのcredentialを定義せず、§3.1・§26・§31・§56.1からLookupとそのcredentialの記述を除いた。`API-ADM-REC-006` は受信済みの署名検証済みWebhook receiptだけで判定し、provider credentialを要求しない（`SPEC-120` §28.3、`OPEN-MAIL-6`）。
- **追記（G-d9。利用者の決定、2026-12-21）:** §29に、ZeptoMailのoldの鍵はAgentの鍵を変えてから24時間が経つまで削除しないことを加えた（再配信が最初の署名のまま届くため。`SPEC-140` `SEC-EML-013`）。
- **残作業:** Agentの構成（`SPEC-120` `OPEN-MAIL-8`。2026-12-09時点で未作成）、Neon Auth SMTPの `staging` での確認（`OPEN-MAIL-9`。`development` は確認済み）、送信ドメインを `production` と `staging` で兼ねるか（`OPEN-MAIL-10`）は、spikeと運営の作業で確定する。実装（`packages/config` の設定名ほか）はL3-1aで行う。

### UCR-180-009 — INCORPORATED

- **Status:** `INCORPORATED`（本改訂 v2.11.0、`SPEC-140` v2.9.0、`SPEC-160` v2.12.0、`SPEC-110` v2.23.0、`SPEC-170` v2.16.0）。現在の契約は本文を正とし、本記録は経緯である。
- **対象:** SPEC-180（§26、§29、§30.2 `INF-PRV-005`、§40、§80 項目61）。`SPEC-140` §46.1・§85、`SPEC-160` §30（`OBS-WHK-005`）・§59、`SPEC-110` §32 手順3に及ぶ。
- **現在の仕様（改訂前）:** `SPEC-140` §46.1 はroutine rotationでcurrent / previousのdual verificationを最大24時間許し、どちらで検証成功したかをinternal metadataとして区別するとする。本書 §29 はcurrent / previousの両方をsealed配置するとする。しかし本書にはStripe webhookの秘密の変数名がなく（§31 には `RESEND_WEBHOOK_SECRET` がある）、previousの未設定時の扱い、起動時の検証（`SEC-KEY-006`）、24時間の守り方、internal metadataの置き場所（log / snapshot / 列）が定められていなかった。
- **要求する変更:** 1. `STRIPE_WEBHOOK_SECRET`（必須）と `STRIPE_WEBHOOK_SECRET_PREVIOUS`（任意。未設定・空文字列なら重なりなし）を置く（§30.2）。2. previousがcurrentと同じ値なら起動を失敗させる（`INF-PRV-005`、`SEC-KEY-006`、`INF-HLT-002`）。3. 24時間は §29 の手順で守り、APIは時刻で判定しない。4. どちらで検証したかは `SPEC-160` §30 のlogの項目 `signature_secret_slot`（`CURRENT` / `PREVIOUS`）に残し、Webhook Receiptの `canonical_snapshot` と列には残さない。
- **理由:** 変数名・未設定時・起動時の検証が決まらないと、configのschemaとreadinessを書けない。記録先は `SPEC-160` のtaxonomyの変更で、実装側で決められない。
- **検討した別案:** (1) `STRIPE_WEBHOOK_SECRET_PREVIOUS_EXPIRES_AT`（UTC時刻）を足し、時刻を過ぎたpreviousを検証に使わずreadinessをfalseにする案。24時間を機械的に守れるが、変数と判定が増えるため採らなかった。(2) どちらで検証したかを `canonical_snapshot` に残す案。DBに残るが、`SPEC-100` §22 の「retry / correlationに必要な最小snapshot」の範囲を広げるため採らなかった。
- **変更しない場合の影響:** rotationの重なりを運用できず、currentを差し替えた時点から旧secretで署名された配送が400になる。`SPEC-140` §46.1 の「区別する」を満たせない。
- **影響を受ける可能性がある仕様書:** SPEC-140、SPEC-160、SPEC-110、SPEC-170（いずれも変更した）。SPEC-190（§24 の named secret「Stripe webhook secret」がcurrent / previousを含む。変更不要）、SPEC-100（列を変えない。変更不要）、SPEC-120（Resendの秘密の同じ欠落は本UCRの対象外。理由は「範囲外」）。
- **反映先:** 本書 §26、§29、§30.2（`INF-PRV-005`）、§40、§80 項目61。`SPEC-140` v2.9.0 §46.1・§85・§101.12、`SPEC-160` v2.12.0 §30（`OBS-WHK-005`）・§59 項目77・§60、`SPEC-110` v2.23.0 §32 手順3・§66、`SPEC-170` v2.16.0 §47・§78。新しいState・Operation・Capability・error code・DB role・DB列は追加していない。追加した変数は上記の2つだけである。
- **決定（利用者、2026-12-12）:** 本記録の要求する変更のとおり（UCR案W-1の推奨案A）。
- **範囲外:** `RESEND_WEBHOOK_SECRET`（`SPEC-120` §24.1）のrotationの重なりの変数。Resend Webhookの受信を実装する前に別のUCRで扱う。
- **残作業:** 実装（`packages/config` のpreviousの読込みと検証、verifierの2つの秘密、log）とそのTestは後続のPull Request（PR-L1-4a、OBSのPR）で行う。

### UCR-030-002（SPEC-030起票）

- **Status:** `INCORPORATED`（`SPEC-030 v2.3.0`、`SPEC-100 v2.7.0`。本書は記録の追加だけのv2.9.1。プロジェクト所有者の決定、2026-12-01）
- **内容:** 初期データの投入で、入力の販売設定（保留の `null` を除く）の `currency` が1種類でない場合と、作成する販売設定の `currency` が当該Eventの既存の販売設定と異なる場合を、入力の検証の失敗として `FAILED` とする（`SPEC-100` `DB-SEED-003`、`SPEC-030` `BR-SAL-009`）。`UCR-180-007` の2026-11-24の決定のうち「検証はDBのCHECKと同じ条件だけとする」を、この点で改めた。`currency` を特定の値に固定しない点は変えない。
- **本書側反映:** なし。§45.3は入力の検証を `SPEC-100 §13.5` に委ね、`INF-SEED-004` の「入力が不正なときは `FAILED`」がこの検証の失敗にも当たる。結果の区分、終了code、出力項目（`INF-SEED-005`）は変更しない。
- **残作業:** 投入コマンド（`packages/db/src/initial-data`）の検証とそのTest（`SPEC-170` `TST-SEED-003`）は後続のPull Requestで行う。staging・Productionの入力は、販売設定の `currency` を1種類にそろえる。

### UCR-030-005（SPEC-030起票）

- **Status:** `INCORPORATED`（`SPEC-030 v2.6.0`、`SPEC-100 v2.10.0`。本書は記録の追加だけのv2.10.1。プロジェクト所有者の決定、2026-12-08）
- **内容:** 初期データの投入で、入力のEntry Ticket Offering、Goods、Karaoke Sales Configurationの `name` をtrimしてから `SPEC-030` `BR-SAL-010`（空でない、well-formed、1〜200 Unicode code points、`Cc` を含まない）で検証し、作成する行にはtrim後の値を保存する。反する値は入力の検証の失敗として `FAILED` とする（`SPEC-100` `DB-SEED-003`）。`UCR-180-007` の2026-11-24の決定のうち「名前の空文字を拒否する規則は足さない」を、販売設定の名称についてだけ改めた。EventとExclusive Scopeの名称、Scope名の重複の扱いは変えない。
- **本書側反映:** なし。§45.3は入力の検証を `SPEC-100 §13.5` に委ね、`INF-SEED-004` の「入力が不正なときは `FAILED`」がこの検証の失敗にも当たる。結果の区分、終了code、出力項目（`INF-SEED-005`）は変更しない。
- **残作業:** 投入コマンド（`packages/db/src/initial-data`）の検証とそのTest（`SPEC-170` `TST-SEED-003`）は後続のPull Requestで行う。staging・Productionの入力の販売設定の名称は、`BR-SAL-010` を満たす値にする。

### UCR-030-006（SPEC-030起票）

- **Status:** `INCORPORATED`（`SPEC-030 v2.7.0`、`SPEC-100 v2.11.0`。本書は記録の追加だけのv2.10.2。プロジェクト所有者の決定、2026-12-11）
- **内容:** 初期データの投入で、入力のEntry Ticket Offering、Goods、Karaoke Sales Configurationの `unit_amount` を `SPEC-030` `BR-SAL-011` の金額の上限（通貨の最小単位で99,999,999以下）でも検証し、上限を超える値は入力の検証の失敗として `FAILED` とする（`SPEC-100` `DB-SEED-003`）。DBには金額の上限のCHECKを加える（`SPEC-100` `DB-MNY-003`）。既存の行に違反があればmigrationが失敗してdeploymentが止まり、合成データだけを持つ環境ではそのDBを作り直して解消する。
- **本書側反映:** なし。§45.3は入力の検証を `SPEC-100 §13.5` に委ね、`INF-SEED-004` の「入力が不正なときは `FAILED`」がこの検証の失敗にも当たる。結果の区分、終了code、出力項目（`INF-SEED-005`）は変更しない。
- **残作業:** 投入コマンド（`packages/db/src/initial-data`）の検証とそのTest（`SPEC-170` `TST-SEED-003`）は後続のPull Requestで行う。staging・Productionの入力の販売設定の `unit_amount` は、`BR-SAL-011` を満たす値にする。

### UCR-030-008（SPEC-030起票）

- **Status:** `INCORPORATED`（`SPEC-030 v2.8.0`、`SPEC-100 v2.16.0`。本書は記録の追加だけのv2.12.1。プロジェクト所有者の決定、2026-12-29）
- **内容:** 初期データの投入で、入力の `event` の `name` がCR（U+000D）・LF（U+000A）を含む場合を、入力の検証の失敗として `FAILED` とする（`SPEC-030` `BR-EVT-006`、`SPEC-100` `DB-SEED-003`）。DBにCHECK `ck_events_name_single_line` を足したので、`UCR-180-007` の2026-11-24の決定（入力はDBのCHECKと同じ条件で検証する）のまま、検証する条件が増える。Eventの名称のtrim・長さ・ほかの文字の扱いと、Exclusive Scopeの名称は変えない。
- **本書側反映:** なし。§45.3は入力の検証を `SPEC-100 §13.5` に委ね、`INF-SEED-004` の「入力が不正なときは `FAILED`」がこの検証の失敗にも当たる。結果の区分、終了code、出力項目（`INF-SEED-005`）は変更しない。CHECKの追加は、required要素を変えずに制約を足す変更として、`INF-HLT-006` の許容範囲にある。
- **残作業:** 投入コマンド（`packages/db/src/initial-data`）の検証とそのTest（`SPEC-170` `TST-SEED-003`）は後続のPull Requestで行う。staging・Productionの入力のEventの名称は1行にする。

### UCR-070-003（SPEC-070起票）

- **Status:** `INCORPORATED`（`SPEC-070 v2.5.0`。本書は §30 の1文の追加。v2.11.0）
- **内容:** 本システムはStripe Connectを使わず、各環境のWebhook endpointを自アカウントのEventを受ける設定にする。トップレベルの `account` が欠落・nullのいずれでもないEventは `SPEC-110` §32 手順5で拒否する。
- **本書側反映:** §30。

本仕様は、Infrastructure Ownerとして明示的に委譲されたEnvironment、DB principal、Secret placement、scheduler、health、deployment、Audit access/purge、observability backend、backup / restore、Test gateの具体化だけを行っている。

`UCR-130-001〜004/006`、`UCR-150-001〜002`、`UCR-170-001` はCanonical化済みであり、対応operationを既存Hono / Railway / Observability topologyへ配置する。`UCR-130-005`（Operational query index）のみ `DEFERRED_NONBLOCKING` として継承し、speculative indexを配置しない。

---

# Part XXIII — External Provider Capability Validation Note

## 82. 非Canonical参考

以下は2026-10-25の構成改定と2026-11-22の改定（`UCR-180-005`）で参照した公式資料であり、外部SLAや未検証のHono proxy / account linkingを保証する根拠には使用しない。Provider capability変更時は本仕様のInfrastructure実装を再検証する。

- Railway Cron Jobs: https://docs.railway.com/cron-jobs
- Railway Healthchecks: https://docs.railway.com/deployments/healthchecks
- Railway Private Networking / Sealed Variables: https://docs.railway.com/networking/private-networking / https://docs.railway.com/variables
- Railway Environments / PR environments / Duplicate Environment: https://docs.railway.com/environments（2026-11-22参照。environmentへの変更はそのenvironmentに閉じる。複製はservice・変数・設定を写し、Sealed Variablesを写さない。複製時のvolume・domainの扱いは記載がなく未確認）
- Railway Private Networking（environmentごとのnetwork）: https://docs.railway.com/networking/private-networking/how-it-works（2026-11-22参照。別のenvironmentのserviceへはprivate networkで到達できない）
- Railway Sealed / Shared Variables: https://docs.railway.com/variables（2026-11-22参照。Sealed Variablesは読み戻せず、複製・PR environmentへ写らない。Shared Variablesはenvironment単位で定義する。別のenvironmentのshared variableを参照できるかは記載がなく未確認）
- Railway tokens: https://docs.railway.com/reference/public-api / https://docs.railway.com/reference/cli-api（2026-11-22参照。project tokenは1つのenvironmentに限定される。Account tokenは権限の及ぶ全resource、Workspace tokenはworkspace内に及ぶ）
- Railway roles / Environment RBAC: https://docs.railway.com/reference/teams / https://docs.railway.com/enterprise/environment-rbac（2026-11-22参照。Restricted environmentはEnterprise / committed spend planだけ。protected environmentの機能は記載がない。現在の契約で使えるかは未確認）
- Neon connection / restore: https://neon.com/docs/connect/connect-from-any-app / https://neon.com/docs/introduction/branch-restore
- Neon Managed Auth / JWT / region: https://neon.com/docs/auth/about / https://neon.com/docs/auth/guides/plugins/jwt / https://neon.com/docs/introduction/regions
- Neon Auth production / SMTP / email customization: https://neon.com/docs/auth/production-checklist / https://neon.com/docs/auth/guides/customize-emails
- Neon Auth Google / Email OTP / Magic Link: https://neon.com/docs/auth/guides/setup-oauth / https://neon.com/docs/auth/guides/plugins/email-otp / https://neon.com/docs/auth/guides/plugins/magic-link
- ZeptoMail SMTP / Send Mail API / Webhook / Email Logs API: Zohoの公式ヘルプ（ZeptoMail、Zoho CPaaS。2026-11-17参照。実機の確認は `SPEC-120` §56 の `OPEN-MAIL-1〜10`）
- Cloudflare Pages Direct Upload / preview / rollback: https://developers.cloudflare.com/pages/get-started/direct-upload/ / https://developers.cloudflare.com/pages/configuration/preview-deployments/ / https://developers.cloudflare.com/pages/configuration/rollbacks/
- Cloudflare Pages headers / SPA routing: https://developers.cloudflare.com/pages/configuration/headers/ / https://developers.cloudflare.com/pages/configuration/serving-pages/
- Railway regions: https://docs.railway.com/deployments/regions
- Railway Redis / cache-vs-store: https://docs.railway.com/databases/redis / https://docs.railway.com/guides/redis-cache-vs-store（2026-11参照。TLS・実version・料金は未確認であり、§17.2の検証対象）
- Better Stack OpenTelemetry / retention API / source maps: https://betterstack.com/docs/logs/open-telemetry/ / https://betterstack.com/docs/logs/api/create-a-source/ / https://betterstack.com/docs/errors/collecting-errors/upload-source-maps/
- Healthchecks.io: https://healthchecks.io/docs/
- Cloudflare R2 S3 / lifecycle: https://developers.cloudflare.com/r2/get-started/s3/ / https://developers.cloudflare.com/r2/buckets/object-lifecycles/

---

## 83. 最終確認

本仕様は意図的に次を行っていない。

- Business System Boundaryの変更
- Browser direct DB mutation
- new Domain State / API Operationの追加
- canonical recovery commandをHono API以外の経路や新規workerへ配置すること
- Observability threshold / metric schemaの再定義
- Reliability cadenceの変更
- Provider Result Unknownの推測確定
- Production Secret / Production Dataのtest利用
- runtimeへのmigration superuser付与
- alert delivery failureを同じ壊れたalert pathだけで監視
- destructive down migrationをrollback authority化
- external Provider SLA / retention保証の捏造
