# mcp-apple-calendar

Apple カレンダー（iCloud CalDAV）を参照・編集するためのリモート MCP（Model Context Protocol）サーバーです。Cloudflare Workers と Cloudflare Access（Managed OAuth）を組み合わせて動作し、リポジトリをクローンして自分の環境変数・シークレットを設定するだけで誰でも自分の Apple アカウントでデプロイ・利用できます。

> **注意（Apple リマインダーについて）**: iOS 13 / macOS Catalina 以降、Apple リマインダーは CalDAV（`VTODO`）から独自の CloudKit 基盤へ移行したため、iCloud CalDAV とアプリ用パスワードでは現在のリマインダーへアクセスできません。本サーバーは Apple カレンダー（`VEVENT`）専用です。

## 提供する MCP ツール

| ツール名         | 種別 | 主なパラメータ                                                                                                                    | 概要                                                                                       |
| ---------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `list_calendars` | 参照 | なし                                                                                                                              | `VEVENT` を扱うカレンダー一覧（`calendarId`, `name`, `color`, `readOnly`）を返します       |
| `list_events`    | 参照 | `timeMin`, `timeMax`, `calendarId?`, `expandRecurring?`, `maxResults?`                                                            | 指定期間の予定一覧を UTC 基準で返します（`calendarId` 省略時は全カレンダー横断）           |
| `get_event`      | 参照 | `calendarId`, `eventId`                                                                                                           | 単一予定の詳細と `etag` を取得します                                                       |
| `search_events`  | 参照 | `query`, `calendarId?`, `timeMin?`, `timeMax?`, `recurringOnly?`, `maxResults?`                                                   | タイトル・説明・場所を大文字小文字区別なくキーワード検索します                             |
| `create_event`   | 作成 | `calendarId`, `summary`, `start`, `end`, `allDay?`, `description?`, `location?`, `structuredLocation?`, `url?`, `recurrenceRule?` | 新規予定を作成します（`If-None-Match: *`）                                                 |
| `update_event`   | 更新 | `calendarId`, `eventId`, `etag`, `recurrenceId?`, および編集可能フィールド                                                        | 既存予定を `GET` し、指定された許可フィールドのみ差し替えて `If-Match` 付きで `PUT` します |
| `delete_event`   | 削除 | `calendarId`, `eventId`, `etag`, `recurrenceId?`                                                                                  | 予定を削除します（`destructiveHint: true`）                                                |

### 繰り返し予定

- 作成するには、`create_event` に `recurrenceRule` を指定します。たとえば月曜日から始まる毎週の予定を 10 回作るには `FREQ=WEEKLY;BYDAY=MO;COUNT=10` を渡します。`UNTIL` を使う場合は、時刻付きの予定では UTC（例 `20261231T235959Z`）、終日予定では日付（例 `20261231`）を指定します。
- 1 回分を変更するには、`update_event` に `calendarId`、`eventId`、`etag`、`recurrenceId` と編集する項目を渡します。この操作で例外予定を作成し、既存の例外があれば更新します。日時を変更した後も、`recurrenceId` には元の開催日時を使います。
- `search_events` に `recurringOnly: true` を指定すると、繰り返し予定に絞ってキーワード検索できます。`timeMin` と `timeMax` を指定すると、期間内の開催回とその `recurrenceId` が返ります。`list_events` からも取得できます。
- `delete_event` に `recurrenceId` を指定すると、その回だけを削除します。省略すると、例外予定を含むシリーズ全体を削除します。更新・削除には対象シリーズの最新の `etag` を使用してください。

### 編集可能フィールドの制限（安全設計）

- 予定の基本情報として `create_event` / `update_event` で指定できるのは **`summary`, `start`, `end`, `allDay`, `description`, `location`, `structuredLocation`, `url`** の 8 フィールドです。
  - `structuredLocation` は Apple Calendar の `X-APPLE-STRUCTURED-LOCATION`（`title`, `latitude`, `longitude`, `radius?`）に対応します。`location` のみ指定時は `X-APPLE-STRUCTURED-LOCATION` を削除し、`structuredLocation` のみ指定時は `LOCATION` を削除、`location: ""` 指定時は両方を削除します。
- Zod `.strict()` スキーマにより、各ツールの入力に定義されていないフィールド（`rrule`, `attendees`, `alarms`, `organizer` 等）は拒否されます。
- `update_event` は Read-Modify-Write（`GET` → 許可フィールドのみマージ → `If-Match` 付き `PUT`）で動作し、既存の `RRULE`、`VALARM`、`ATTENDEE`、`ORGANIZER`、`X-APPLE-*`、`VTIMEZONE` などのプロパティを保持します。
- 日時はすべて **UTC（ISO 8601）** を基準とします（終日予定のみ `YYYY-MM-DD`、RFC 5545 に従い終了日は排他）。

## セットアップ手順

### 1. Apple アプリ用パスワードの発行

1. Apple Account で 2 ファクタ認証（2FA）が有効になっていることを確認します。
2. [account.apple.com](https://account.apple.com) にサインインし、**「サインインとセキュリティ」→「アプリ用パスワード」** を開きます。
3. 新しいアプリ用パスワード（`xxxx-xxxx-xxxx-xxxx` 形式）を発行します。

### 2. 依存関係のインストール

```bash
npm install
```

### 3. ローカル開発

`.dev.vars.example` をコピーして `.dev.vars` を作成し、自分の認証情報を入力します（`.dev.vars` は `.gitignore` 済みです）。

```bash
cp .dev.vars.example .dev.vars
```

```dotenv
AUTH_BYPASS_FOR_LOCAL_DEV="true"
APPLE_ID="your-apple-id@example.com"
APPLE_APP_SPECIFIC_PASSWORD="xxxx-xxxx-xxxx-xxxx"
```

ローカルで起動します:

```bash
npm run dev
```

`http://localhost:8787/mcp` で MCP エンドポイントが起動します。

#### MCP Inspector でのローカル動作確認

`npm run dev` を起動した状態で、別のターミナルから MCP Inspector を起動するとブラウザ UI 上で各ツールの動作確認ができます:

```bash
npx @modelcontextprotocol/inspector
```

起動したブラウザ画面で以下のように接続します:

1. **Transport Type** に `Streamable HTTP` を選択
2. **URL** に `http://localhost:8787/mcp` を入力（`.dev.vars` で `AUTH_BYPASS_FOR_LOCAL_DEV="true"` を設定しているため認証ヘッダは不要です）
3. **Connect** をクリックし、**Tools** タブから `list_calendars` や `list_events` などを実行

---

### 4. 本番セットアップと GitHub 自動 CD（`cf` CLI / Cloudflare Access）

リポジトリ内の `wrangler.jsonc` には、誰でもクローンして利用できるよう個人ドメインや Access の設定値を一切含めていません。本番デプロイ時もアカウント固有値はリポジトリにコミットせず、Secret・Cloudflare 側の変数・または `.gitignore` 済みのローカル設定ファイルで管理します。

> **カスタムドメインの階層に関する注意**
> Cloudflare の無料 Universal SSL がカバーするのは 1 階層目のサブドメイン（例: `mcp-apple-calendar.example.com`）までです。`xxx.mcp.example.com` のような 2 階層目は有料の Advanced Certificate Manager が必要になるため、1 階層目のサブドメインを使用してください（同じ Cloudflare アカウントに対象ドメインのゾーンが存在する前提です）。

#### 4.1 `cf` CLI へのログイン

`devDependencies` に含まれる `cf` CLI を使って認証します:

```bash
npx cf auth login
npx cf auth whoami
```

#### 4.2 Worker の初回デプロイと Secret 登録

まずカスタムドメインを紐づけて Worker を初回デプロイし、Apple 認証情報を Secret として登録します:

```bash
# 初回デプロイ（カスタムドメインを作成）
npx wrangler deploy --domain mcp-apple-calendar.example.com

# Apple 認証情報を Secret として登録
npx wrangler secret put APPLE_ID
npx wrangler secret put APPLE_APP_SPECIFIC_PASSWORD

# 登録済み Secret の確認
npx cf workers secrets list --script-name mcp-apple-calendar
```

#### 4.3 `cf` コマンドで Cloudflare Access（Managed OAuth）を設定

1. **IdP の設定**:
   Cloudflare Zero Trust ダッシュボードの **Settings > Authentication > Login methods** から、ログインに使う IdP（GitHub または Google）を追加します。

2. **Access Policy の確認・作成**:
   既存の再利用可能ポリシーを使う場合は `id` を控えます。新しく作る場合は `create` します:

   ```bash
   npx cf zero-trust access policies list

   # 新規作成する場合の例
   npx cf zero-trust access policies create \
     --body '{
       "name": "mcp-apple-calendar-users",
       "decision": "allow",
       "include": [{"email": {"email": "you@example.com"}}]
     }'
   ```

3. **Self-hosted Application の作成（Managed OAuth + DCR 有効化）**:
   上で確認した `<POLICY_ID>` を指定し、Worker のカスタムドメインに対して Access アプリケーションを作成します:

   ```bash
   npx cf zero-trust access applications create \
     --body '{
       "name": "MCP: Apple Calendar",
       "domain": "mcp-apple-calendar.example.com",
       "type": "self_hosted",
       "session_duration": "24h",
       "oauth_configuration": {
         "enabled": true,
         "dynamic_client_registration": {
           "enabled": true,
           "allowed_uris": [
             "https://oauth-redirect.googleusercontent.com/r/*",
             "https://oauth-redirect.googleusercontent.com/a/*",
             "https://oauth-redirect-sandbox.googleusercontent.com/r/*",
             "https://oauth-redirect-sandbox.googleusercontent.com/a/*",
             "https://oauth-redirect-test.googleusercontent.com/r/*",
             "https://oauth-redirect-test.googleusercontent.com/a/*"
           ]
         }
       },
       "policies": ["<POLICY_ID>"]
     }'
   ```

   > **Gemini Web 利用時に `allowed_uris` へ 6 パターン必要な理由**:
   > Gemini Web は動的クライアント登録（DCR: `POST /cdn-cgi/access/oauth/registration`）の際、本番用だけでなく `oauth-redirect` / `oauth-redirect-sandbox` / `oauth-redirect-test` × `/r/*`・`/a/*` の計 6 つの `redirect_uris` を同時に送信します。Cloudflare Access はいずれか 1 つでも `allowed_uris` に一致しないと `400 invalid_client_metadata` で登録を拒否するため、6 パターンすべてを登録してください。

4. **環境変数の反映**:
   上記コマンドの出力 JSON に含まれる `aud` を確認し、Worker に `ACCESS_TEAM_DOMAIN`、`ACCESS_POLICY_AUD`、`ALLOWED_EMAILS` を反映します:

   ```bash
   npx wrangler deploy \
     --domain mcp-apple-calendar.example.com \
     --var "ACCESS_TEAM_DOMAIN:https://your-team.cloudflareaccess.com" \
     --var "ACCESS_POLICY_AUD:<AUD>" \
     --var "ALLOWED_EMAILS:you@example.com"
   ```

#### 4.4 `cf` コマンドで GitHub からの自動 CD（Workers Builds）を設定

Cloudflare の **Workers Builds（GitHub App 連携）** を使うと、GitHub Actions 用の `CLOUDFLARE_API_TOKEN` を管理せずに、`main` ブランチへの push をトリガーにして自動テスト・自動デプロイできます。

> **前提**: Cloudflare Dashboard（**Workers & Pages**）上で、対象 GitHub アカウント／リポジトリへの Cloudflare GitHub App 連携が一度許可されている必要があります。

1. **Worker の `script-tag`（内部 ID）と Build Token を確認・作成**:

   ```bash
   # Worker の情報（id / tag）を確認
   npx cf workers get mcp-apple-calendar

   # 既存の Build Token を確認（なければ作成）
   npx cf builds tokens list
   # npx cf builds tokens create --build-token-name "mcp-apple-calendar-build" --cloudflare-token-id "<API_TOKEN_ID>" --build-token-secret "<API_TOKEN_SECRET>"
   ```

2. **GitHub リポジトリ接続（`repos connections`）を作成**:

   ```bash
   npx cf builds repos connections upsert \
     --provider-type github \
     --provider-account-id "<GITHUB_ACCOUNT_ID>" \
     --provider-account-name "<GITHUB_OWNER>" \
     --repo-id "<GITHUB_REPO_ID>" \
     --repo-name "mcp-apple-calendar"
   ```

   出力された `uuid`（`<REPO_CONNECTION_UUID>`）を控えます。

3. **ビルドトリガー（`builds triggers`）を作成**:
   `wrangler.jsonc` に個人設定（`routes` や `ACCESS_*`）を書かない運用のため、`--deploy-command` で `--domain` と `--var` を使ってビルド時変数を Worker 実行時 `env` へ渡します。

   ```bash
   npx cf builds triggers create \
     --external-script-id "<WORKER_SCRIPT_TAG>" \
     --repo-connection-uuid "<REPO_CONNECTION_UUID>" \
     --build-token-uuid "<BUILD_TOKEN_UUID>" \
     --trigger-name "Deploy main" \
     --branch-includes main \
     --build-command "npm ci && npm run typecheck && npm test" \
     --deploy-command 'npx wrangler deploy --domain "$CUSTOM_DOMAIN" --var "ACCESS_TEAM_DOMAIN:$ACCESS_TEAM_DOMAIN" --var "ACCESS_POLICY_AUD:$ACCESS_POLICY_AUD" --var "ALLOWED_EMAILS:$ALLOWED_EMAILS"'
   ```

   出力された `trigger_uuid`（`<TRIGGER_UUID>`）を控えます。

4. **トリガーにビルド時変数（ドメイン・Access 設定）を登録**:
   Workers Builds の **Build variables** はビルド／デプロイ時のシェル環境変数としてのみ参照されるため、ここで登録した値を手順 3 の `--deploy-command`（`--domain` / `--var`）経由で Worker 実行時 `env` に反映します。

   ```bash
   npx cf builds triggers environment-variables upsert "<TRIGGER_UUID>" \
     --body '{
       "CUSTOM_DOMAIN": "mcp-apple-calendar.example.com",
       "ACCESS_TEAM_DOMAIN": "https://your-team.cloudflareaccess.com",
       "ACCESS_POLICY_AUD": "<AUD>",
       "ALLOWED_EMAILS": "you@example.com"
     }'
   ```

   > **注意**:
   > `APPLE_ID` と `APPLE_APP_SPECIFIC_PASSWORD` は `--var` で渡さず、4.2 で登録した **Runtime Secret** のまま維持してください（Secret は `wrangler deploy` を実行しても削除されません）。また、`ACCESS_TEAM_DOMAIN` は必ず `https://<your-team>.cloudflareaccess.com` の形式で指定してください。

5. **プレビュー URL 対策と動作確認**:
   - `wrangler.jsonc` で `workers_dev: false` と `preview_urls: false` を指定しているため、Access 未保護の URL は生成されません。
   - 無駄なプレビュービルドを抑えたい場合は、Workers Builds 設定で Non-production branch builds を無効化してください。
   - 手動でビルドを起動・ログ確認したい場合は以下を利用できます:

     ```bash
     npx cf builds create "<TRIGGER_UUID>"
     npx cf builds list
     npx cf builds logs "<BUILD_UUID>"
     ```

   ※ ローカルから手動デプロイしたい場合は、`.gitignore` 済みの `wrangler.local.jsonc` を作成して `npx wrangler deploy -c wrangler.local.jsonc` を実行する方法も利用できます。

#### 4.5 MCP クライアントからの接続と監査ログ

- **Gemini Web からの接続**:
  1. **Customization > Connected Services > + Custom** を開く。
  2. URL に `https://mcp-apple-calendar.example.com/mcp` を入力する。
  3. Cloudflare Access のログイン画面で認可を完了し、`list_calendars` 等を呼び出して動作を確認する。
- **監査ログの確認場所**:
  - **OAuth 認証・認可の成否**: Cloudflare Zero Trust > **Logs > Access**（または `npx cf zero-trust access logs`）
  - **JWT 検証・MCP ツール実行ログ**: Cloudflare Dashboard > Worker > **Logs**（または `npx wrangler tail`）

## 環境変数・シークレット一覧

| 変数名                        | 種別    | 必須     | 説明                                                   |
| ----------------------------- | ------- | -------- | ------------------------------------------------------ |
| `APPLE_ID`                    | Secret  | 必須     | Apple Account のメールアドレス                         |
| `APPLE_APP_SPECIFIC_PASSWORD` | Secret  | 必須     | 16 文字のアプリ用パスワード                            |
| `APPLE_CALDAV_BASE_URL`       | Env Var | 任意     | CalDAV ベース URL（既定: `https://caldav.icloud.com`） |
| `ACCESS_TEAM_DOMAIN`          | Env Var | 本番必須 | Cloudflare Access の Team Domain                       |
| `ACCESS_POLICY_AUD`           | Env Var | 本番必須 | Cloudflare Access の Policy AUD                        |
| `ALLOWED_EMAILS`              | Env Var | 任意     | 許可するメールアドレス（カンマ区切り）                 |
| `AUTH_BYPASS_FOR_LOCAL_DEV`   | Env Var | 開発のみ | `"true"` で Access JWT 検証をバイパス（本番設定禁止）  |

## 検証コマンド

```bash
npm run format:check
npm run typecheck
npm test
```
