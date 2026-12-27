# API Studio Starter Kit (`examples/`)

Zero-secret, runnable examples showcasing **HTTP/REST**, **GraphQL**, **gRPC**, and **OpenAPI 3.1** directly inside Orca — no external API keys or cloud accounts required.

---

## 30-Second Quick Start (Built-in Demo Mock)

1. **Start Demo Mock:** Open the **API Studio** sidebar in Orca and click **Demo Mock**.
   - API Studio launches a loopback `127.0.0.1` mock server and selects `Env: demo` with `{{baseUrl}}` populated automatically.
2. **Open [`orders.http`](./orders.http):** Click the file in Orca to launch API Studio's visual `.http` editor alongside the `Source` tab.
3. **Send `Health check` (`Mod+Enter`):** Hit **Send** on `GET {{baseUrl}}/health` — you get an immediate `200 OK` JSON response with `2/2` passing `# @expect` assertions.
4. **Unlock all 6 Orders endpoints in 1 click (optional):**
   - In the API Studio sidebar, open **Mock -> Generate from OpenAPI**, paste [`openapi.yaml`](./openapi.yaml), and apply the generated routes.
   - Now every request in [`orders.http`](./orders.http) — including `POST /api/orders` (`# @set orderId`), `GET /api/orders/:id` (`# @path id = 42`), `PATCH`, and `DELETE` — runs end-to-end against your local mock server and validates cleanly against `openapi.yaml`.
5. **Try sandboxed scripts (optional):**
   - `Create order` includes `# @pre-script` and `# @post-script` hooks. Scripts are disabled by default for safety; enable `allowScripts: true` in API Studio plugin settings to execute them.

> **Using your own local server on port `4510`?** Enable the disabled `baseUrl = http://127.0.0.1:4510` entry in `orders.http`'s **File Variables** bar (or set `webhookPort: 4510` in plugin settings).

---

## Included Files

| File | Protocol / Format | What It Showcases | How to Open in Orca |
| --- | --- | --- | --- |
| [`orders.http`](./orders.http) | HTTP / REST (`.http`) | `# @auth-default bearer {{API_TOKEN}}`, `# @auth none` opt-out, `# @path id = 42`, `# @expect` assertions, `# @set orderId = $.id` chaining, `# @retry`, `# @pre-script` / `# @post-script`, `{{$uuid}}`, `{{$isoTimestamp}}` | Open directly in Orca (default visual `.http` editor) |
| [`orders.graphql`](./orders.graphql) | GraphQL (`.graphql`) | `# @endpoint {{baseUrl}}/graphql`, `# @auth`, `# @header`, `# @variables`, plus named `query GetOrder`, `mutation CreateOrder`, and `subscription OrderUpdated` operations | Open with **GraphQL Studio** (`Open With -> GraphQL Studio`) |
| [`orders.proto`](./orders.proto) | Protobuf / gRPC (`.proto`) | `acme.orders.v1.OrderService` covering all 4 gRPC modes: Unary (`GetOrder`), Server Streaming (`ListOrders`), Client Streaming (`UploadOrders`), and Bidi Streaming (`WatchOrderStream`) | Select in the API Studio sidebar **gRPC Studio** tab (or click in Workspace Tree) |
| [`openapi.yaml`](./openapi.yaml) | OpenAPI 3.1 (`.yaml`) | Full OpenAPI 3.1.0 contract matching every endpoint in `orders.http` for 1-click Local Mock generation, 2-way `.http` sync, and Live Response Schema Validation | Import via **OpenAPI Sync / Validator** or **Mock -> Generate from OpenAPI** |

---

## Zero-Secret Hygiene

All starter files reference placeholder variables (`{{baseUrl}}`, `{{API_TOKEN}}`) rather than literal credentials. To test secret storage and automatic scrubbing across history, codegen, and AI Agent handoff, add a sample `API_TOKEN` in the **Secrets** section of the API Studio sidebar (stored encrypted in Orca's OS Keyring).
