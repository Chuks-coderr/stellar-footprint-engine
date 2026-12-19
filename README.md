# 🚀 Stellar Footprint Service

[![CI](https://github.com/Mossad-esc/stellar-footprint-engine/actions/workflows/ci.yml/badge.svg)](https://github.com/Mossad-esc/stellar-footprint-engine/actions/workflows/ci.yml)
[![Docker Publish](https://github.com/Mossad-esc/stellar-footprint-engine/actions/workflows/release.yml/badge.svg)](https://github.com/Mossad-esc/stellar-footprint-engine/actions/workflows/release.yml)
[![codecov](https://codecov.io/gh/Mossad-esc/stellar-footprint-engine/branch/main/graph/badge.svg)](https://codecov.io/gh/Mossad-esc/stellar-footprint-engine)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](https://opensource.org/licenses/MIT)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen)](https://nodejs.org/)

**Pre-flight Simulation & Developer Experience (DX) for Soroban Smart Contracts**

A backend service that automates the complex footprint extraction process for Stellar/Soroban transactions, acting as a middleman between your frontend and the Stellar RPC network.

---

## 🎯 Why This Exists

One of the biggest hurdles in Soroban development is that you cannot simply "send" a transaction — you must first tell the network exactly which ledger entries you plan to touch (the **Footprint**). This service automates that complex step.

### The Problem

- Every Soroban transaction requires a footprint (read-only and read-write ledger keys)
- Manually calculating footprints is error-prone and tedious
- Frontends would need to bundle massive amounts of simulation logic
- Resource fees depend on accurate footprint optimization

### The Solution

This service centralizes the "pre-flight" heavy lifting:

1. **Simulation** — Calls Stellar's `simulateTransaction` endpoint
2. **Extraction** — Parses results to extract `read_only` and `read_write` footprints
3. **Optimization** — Analyzes simulation to identify unnecessary ledger entries
4. **Cost Estimation** — Returns resource costs (CPU instructions, memory bytes)

**Result:** Frontends send user intent → Service returns optimized footprint → User signs and submits.

---

## 🏗️ Architecture

```mermaid
sequenceDiagram
    participant Client
    participant Service as Footprint Service
    participant Cache as Redis Cache
    participant RPC as Stellar RPC

    Client->>Service: POST /api/v1/simulate { xdr, network }

    Service->>Service: Validate request (XDR present, content-type)
    alt Validation fails
        Service-->>Client: 400 Bad Request
    end

    Service->>Cache: GET cache key (hash of xdr + network)
    alt Cache hit
        Cache-->>Service: Cached result
        Service-->>Client: 200 OK (footprint + cost) [from cache]
    else Cache miss
        Service->>RPC: simulateTransaction(tx)

        alt RPC circuit breaker open
            Service-->>Client: 503 Service Unavailable
        else RPC error
            RPC-->>Service: Simulation error
            Service-->>Client: 422 Unprocessable Entity { error }
        else Restoration required
            RPC-->>Service: RestoreFootprint response
            Service-->>Client: 422 Unprocessable Entity { error: "restoration required" }
        else Success
            RPC-->>Service: Simulation result (footprint + cost)
            Service->>Service: Extract & optimize footprint
            Service->>Cache: SET cache key → result (TTL)
            Service-->>Client: 200 OK { footprint, cost }
        end
    end
```

For a detailed explanation of each component and design decisions, see [docs/architecture.md](./docs/architecture.md).

---

## 📦 Installation

### Quick Start

> **Prerequisites:** Node.js >= 22.12.0. Use [nvm](https://github.com/nvm-sh/nvm) and run `nvm use` to automatically switch to the correct version.

### Soroban transaction inspection

Simulation includes a `ttl` map keyed by ledger key XDR and `ttlInfo` on parsed persistent Soroban footprint entries. Remaining lifetime is `liveUntilLedger - latestLedger`, using the simulation response ledger. `ttlWarnings` flags entries with fewer than 240,000 ledgers remaining; `requiresExtension` uses a 100,000 ledger safety threshold. Configure these with `TTL_WARNING_THRESHOLD_LEDGERS` and `TTL_EXTENSION_SAFETY_LEDGERS`. Archived entries report `requiresRestore`. Expiration fields are `null` whenever RPC does not supply the TTL; unavailable metadata never becomes a fabricated expiration. `cost.ttlExtension` recommends a relative `extendTo` ledger count and indicates whether restoration must happen first. The existing `warnings` array also includes TTL warnings.

`POST /api/v1/simulate/dry-run` reads the transaction locally, without RPC configuration or requests. Each contract operation includes an `invocation` with its contract address, function name, formatted `args`, `argTypes`, and `interfaceEstimation`. Integers retain their full precision. SEP-41 and SEP-40 estimates match known method signatures; governance estimates use common method names. These are estimates of the invocation, not proof that the contract implements an interface. `authEntries` describes the authorization trees already present in the envelope; static analysis cannot discover additional authorization requested by contract execution.

Simulation reads authorization from `result.auth` and walks each invocation tree. `requiredSigners` deduplicates credential authorizers; addresses appearing only in arguments do not become signers. `signerThresholdReports` compares supplied Ed25519 signer weights to ledger account thresholds per authorization tree. Payment calls use the medium threshold; common admin method names and contract creation use the high threshold as a conservative estimate, including nested calls. The report checks weights, not the cryptographic validity of address credential signatures or arbitrary contract authorization policies. A missing account entry or custom contract authorizer produces `null` threshold and sufficiency values. Signatures from different trees are never combined.

The parser recognizes all active ledger key variants, including configuration and TTL keys. Unsupported future keys are returned as `Unknown` with their original base64 XDR.

```bash
# Clone the repository
git clone https://github.com/Mossad-esc/stellar-footprint-engine.git
cd stellar-footprint-engine

# Install dependencies
npm install

# Configure environment
cp .env.example .env
# Edit .env with your RPC URLs and keys
```

## 🖥️ CLI Tool (`sfe`)

A command-line tool is bundled with the service for quick terminal-based inspection without writing cURL commands or custom scripts.

### Install globally

```bash
# After building the project
npm run build
npm link        # adds `sfe` to your PATH, or
npx sfe --help
```

### Configuration

| Env variable  | Default                  | Description                           |
|---------------|--------------------------|---------------------------------------|
| `SFE_BASE_URL` | `http://localhost:3000` | URL of the running service            |
| `SFE_API_KEY`  | *(none)*                | API key forwarded as `x-api-key`      |
| `SFE_NETWORK`  | `testnet`               | Default network when `--network` is omitted |

### Commands

#### `sfe simulate <xdr>`

Simulate a Soroban transaction XDR and display footprint, cost, and contracts.

```
sfe simulate <xdr> [--network testnet|mainnet|futurenet] [--json]
```

#### `sfe diff <xdr1> <xdr2>`

Compare the footprints of two transaction XDRs side-by-side.

```
sfe diff <xdr1> <xdr2> [--network testnet] [--json]
```

#### `sfe decode <xdr>`

Decode an XDR string into human-readable JSON without an RPC call.

```
sfe decode <xdr> [--type TransactionEnvelope] [--json]
```

#### `sfe cost <xdr>`

Simulate a transaction and render a human-readable fee summary in XLM and stroops.

```
sfe cost <xdr> [--network testnet] [--json]
```

All commands support `--json` to emit raw JSON — useful for piping into `jq`.

---

## Load Testing

To benchmark the service under concurrent load:

1. Start the local server:
   ```bash
   npm run dev
   ```
2. Run the autocannon load test:
   ```bash
   npm run load-test
   ```

### Available scenarios

The load test supports two scenarios controlled by the `LOAD_TEST_SCENARIO` environment variable:

- **`health`** (default): Tests the `/health` endpoint
- **`batch`**: Tests the `/api/v1/simulate/batch` endpoint with 5 transactions per request

To run the batch simulation scenario:

```bash
LOAD_TEST_SCENARIO=batch npm run load-test
```

### What is tested

This load test runs three concurrency levels against the service:

- `10` connections
- `50` connections
- `100` connections

**Batch simulation scenario** sends POST requests to `/api/v1/simulate/batch` with 5 Soroban transactions per request, simulating realistic workloads where multiple transactions need footprint extraction.

### Metrics explained

- `p50`: median latency, meaning half of requests completed faster than this value.
- `p95`: latency at the 95th percentile, showing how slow the slowest 5% of requests are.
- `p99`: latency at the 99th percentile, showing the tail latency for the slowest 1% of requests.
- `Req/sec`: average number of successful requests per second.
- `Errors(%)`: percentage of requests that failed, timed out, or returned non-2xx responses.

### How to interpret results

- Lower `p50`, `p95`, and `p99` values indicate better request latency.
- A small gap between `p95` and `p99` suggests a stable service under load.
- A low `Errors(%)` means the service handled the traffic reliably.
- For batch scenarios, multiply `Req/sec` by 5 to get the effective transaction simulation throughput.

### Customize the target

By default, the load test targets the health endpoint at `http://localhost:3000/health`.

You can override the base URL using `LOAD_TEST_URL` or change the path via `LOAD_TEST_PATH` (for health scenario only):

```bash
LOAD_TEST_URL=http://localhost:3000 LOAD_TEST_PATH=/metrics npm run load-test
```

For batch simulation testing:

```bash
LOAD_TEST_URL=http://localhost:3000 LOAD_TEST_SCENARIO=batch npm run load-test
```

---

## ⚙️ Configuration

Create a `.env` file in the root directory:

```bash
cp .env.example .env
```

### Getting RPC URLs

- **Testnet (Free):** `https://soroban-testnet.stellar.org`
- **Mainnet:** Get an API key from [Validation Cloud](https://validationcloud.io/) or [Infstones](https://infstones.com/)

---

## 🔧 Environment Variables

| Variable                      | Description                                                                                                                    | Required        | Default                               | Example                                                   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------ | --------------- | ------------------------------------- | --------------------------------------------------------- |
| `NODE_ENV`                    | Runtime environment                                                                                                            | ✅              | —                                     | `production`                                              |
| `PORT`                        | Port the HTTP server listens on                                                                                                | ✅              | `3000`                                | `3000`                                                    |
| `TESTNET_RPC_URL`             | Stellar testnet Soroban RPC endpoint                                                                                           | ✅              | `https://soroban-testnet.stellar.org` | `https://soroban-testnet.stellar.org`                     |
| `MAINNET_RPC_URL`             | Stellar mainnet Soroban RPC endpoint                                                                                           | ⚠️ mainnet only | —                                     | `https://mainnet.stellar.validationcloud.io/v1/<KEY>`     |
| `TESTNET_SECRET_KEY`          | Stellar secret key for testnet signing                                                                                         | ⚠️ if signing   | —                                     | `SXXXXX...`                                               |
| `MAINNET_SECRET_KEY`          | Stellar secret key for mainnet signing                                                                                         | ⚠️ if signing   | —                                     | `SXXXXX...`                                               |
| `NETWORK`                     | Default network when none is specified in request                                                                              | ❌              | `testnet`                             | `mainnet`                                                 |
| `SIMULATE_TIMEOUT_MS`         | Timeout for simulation requests in milliseconds                                                                                | ❌              | `30000`                               | `15000`                                                   |
| `LOG_LEVEL`                   | Logging verbosity (`debug` \| `info` \| `warn` \| `error`)                                                                     | ❌              | `info`                                | `debug`                                                   |
| `COMPRESSION_THRESHOLD`       | Minimum response size in bytes before gzip compression is applied                                                              | ❌              | `1024`                                | `512`                                                     |
| `RPC_POOL_TTL_MS`             | How long an RPC server connection is reused before being recreated (ms)                                                        | ❌              | `300000`                              | `60000`                                                   |
| `IP_ALLOWLIST`                | Comma-separated list of allowed IPs/CIDRs. If set, all other IPs are blocked                                                   | ❌              | —                                     | `192.168.1.0/24,10.0.0.1`                                 |
| `IP_BLOCKLIST`                | Comma-separated list of blocked IPs/CIDRs                                                                                      | ❌              | —                                     | `1.2.3.4,5.6.7.0/24`                                      |
| `BRUTE_FORCE_DELAY_THRESHOLD` | Number of requests from one IP before responses are delayed                                                                    | ❌              | `10`                                  | `5`                                                       |
| `BRUTE_FORCE_BLOCK_THRESHOLD` | Number of requests from one IP before the IP is blocked                                                                        | ❌              | `20`                                  | `15`                                                      |
| `BRUTE_FORCE_WINDOW_MS`       | Rolling time window for brute-force counting (ms)                                                                              | ❌              | `60000`                               | `30000`                                                   |
| `BRUTE_FORCE_DELAY_MS`        | Delay added to responses once delay threshold is hit (ms)                                                                      | ❌              | `5000`                                | `2000`                                                    |
| `BRUTE_FORCE_BLOCK_MS`        | Duration an IP remains blocked (ms)                                                                                            | ❌              | `300000`                              | `600000`                                                  |
| `CB_FAILURE_THRESHOLD`        | Number of RPC failures before the circuit breaker opens                                                                        | ❌              | `5`                                   | `3`                                                       |
| `CB_RECOVERY_MS`              | Time the circuit breaker waits before attempting recovery (ms)                                                                 | ❌              | `30000`                               | `15000`                                                   |
| `BATCH_MAX_SIZE`              | Maximum number of transactions allowed in a single batch simulate request                                                      | ❌              | `10`                                  | `5`                                                       |
| `GRAFANA_USER`                | Grafana admin username (Docker Compose only)                                                                                   | ❌              | `admin`                               | `admin`                                                   |
| `GRAFANA_PASSWORD`            | Grafana admin password (Docker Compose only)                                                                                   | ❌              | `admin`                               | `s3cur3pass`                                              |
| `REDIS_URL`                   | Redis connection URL. When set, enables the Redis cache backend; falls back to in-memory LRU if unset or on connection failure | ❌              | —                                     | `redis://localhost:6379` / `rediss://user:pass@host:6380` |

> ⚠️ = conditionally required. Never commit real secret keys — use your platform's secrets manager in production.

---

## 🚀 Usage

### Development Mode

```bash
npm run dev
npm run dev:watch
```

`npm run dev:watch` uses `nodemon` and the project's `nodemon.json` configuration to restart automatically on `src/**/*.ts` changes.

### Production Build

```bash
npm run build
npm start
```

The service will start on `http://localhost:3000` (or your configured `PORT`).

### Clean Build Artifacts

```bash
npm run clean          # Remove dist/ and coverage/
npm run build:clean    # Clean then rebuild from source
```

---

## 📡 API Reference

### Interactive API Playground (Scalar UI)

In development mode (`NODE_ENV !== "production"`), an interactive API playground powered by **Scalar** is available at:

- **`http://localhost:3000/api/docs`** (alias: `/api/reference`)
- **Raw OpenAPI Spec:** `http://localhost:3000/api/v1/openapi.json`

The playground includes:
- Auto-generated code snippets in **TypeScript / JavaScript**, **Python**, **Go**, and **cURL** for every endpoint
- Real-world Soroban transaction XDR examples
- Interactive **Try It** execution with pre-configured Testnet credentials
- Responsive layout across desktop and mobile viewports

You can also test the API using the [Postman collection](./docs/postman/stellar-footprint-service.postman_collection.json). Import this collection into Postman to get started quickly.

### `POST /api/v1/simulate`

Simulate a Soroban transaction and extract its footprint.

#### Request Body

```json
{
  "xdr": "AAAAAgAAAAC...",
  "network": "testnet",
  "ledgerSequence": 12345678
}
```

| Field            | Type   | Required | Description                                                                                                       |
| ---------------- | ------ | -------- | ----------------------------------------------------------------------------------------------------------------- |
| `xdr`            | string | ✅       | Base64-encoded transaction XDR                                                                                    |
| `network`        | string | ❌       | `"testnet"`, `"mainnet"`, or `"futurenet"` (default: `"testnet"`)                                                 |
| `ledgerSequence` | number | ❌       | Specific ledger sequence to simulate against. Useful for reproducing historical simulation results and debugging. |

#### Success Response (200)

```json
{
  "success": true,
  "footprint": {
    "readOnly": ["AAAABgAAAAHZ...", "AAAABgAAAAHa..."],
    "readWrite": ["AAAABgAAAAHb..."]
  },
  "cost": {
    "cpuInsns": "1234567",
    "memBytes": "8192"
  }
}
```

#### Error Response (422)

```json
{
  "success": false,
  "error": "Transaction requires ledger entry restoration before simulation."
}
```

#### Error Response (400)

```json
{
  "error": "Missing required field: xdr"
}
```

---

## 🧪 Example Usage

### Using `curl`

```bash
curl -X POST http://localhost:3000/api/v1/simulate \
  -H "Content-Type: application/json" \
  -d '{
    "xdr": "AAAAAgAAAADZ1Q...",
    "network": "testnet"
  }'
```

### Using JavaScript (Frontend)

```javascript
async function simulateVote(transactionXdr) {
  const response = await fetch("http://localhost:3000/api/v1/simulate", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      xdr: transactionXdr,
      network: "testnet",
    }),
  });

  const result = await response.json();

  if (result.success) {
    console.log("Footprint:", result.footprint);
    console.log("Estimated cost:", result.cost);
    // Use footprint to assemble final transaction
  } else {
    console.error("Simulation failed:", result.error);
  }
}
```

### Using Python

```python
import requests

response = requests.post('http://localhost:3000/api/v1/simulate', json={
    'xdr': 'AAAAAgAAAADZ1Q...',
    'network': 'testnet'
})

data = response.json()
if data['success']:
    print(f"Read-only entries: {len(data['footprint']['readOnly'])}")
    print(f"Read-write entries: {len(data['footprint']['readWrite'])}")
```

---

## 🛠️ Project Structure

```
stellar-footprint-service/
├── src/
│   ├── api/
│   │   ├── routes.ts           # REST endpoint definitions
│   │   └── controllers.ts      # Request handling logic
│   ├── services/
│   │   └── simulator.ts        # Stellar SDK integration
│   ├── config/
│   │   └── stellar.ts          # Network configurations
│   └── index.ts                # App entry point
├── package.json
├── tsconfig.json
├── .env                        # Environment variables (not committed)
├── .gitignore
└── README.md
```

---

## 📚 Documentation & Tutorials

| Guide / Tutorial | Description |
|---|---|
| [Understanding Soroban Footprints](./docs/guides/understanding-footprints.md) | Beginner-friendly introduction to Soroban footprints and how this service simplifies them |
| [Footprint Optimization Patterns](./docs/guides/footprint-optimization.md) | In-depth guide to minimizing Soroban resource fees with 5 concrete contract patterns |
| [Contributor Onboarding Walkthrough](./docs/contributing/onboarding-walkthrough.md) | Step-by-step guide from cloning the repo to your first merged PR, including setup troubleshooting |
| [Soroban State Archival & Restoration Lifecycle](./docs/guides/state-archival-and-restoration.md) | Deep dive into TTLs, rent, archival states, and recovering entries via `POST /api/v1/restore` |
| [Next.js dApp Integration Tutorial](./docs/tutorials/nextjs-dapp-integration.md) | End-to-end React/Next.js tutorial with Freighter Wallet and copy-pasteable `useSorobanSimulation` hook |
| [Freighter Wallet Integration Guide](./docs/guides/wallet-integration.md) | Wiring up Freighter browser wallet with the simulate → sign → submit flow |
| [Error Handling Guide](./docs/guides/error-handling.md) | Reference of error codes, HTTP status codes, response shapes, and retry strategies |
| [Soroban Error Troubleshooting Handbook](./docs/guides/error-troubleshooting-handbook.md) | Comprehensive troubleshooting handbook mapping cryptic Soroban RPC host errors to plain-English fixes & FAQ |
| [Caching Guide](./docs/guides/caching.md) | Redis vs in-memory dual-backend strategy, TTL configuration, and cache invalidation |
| [Monitoring Guide](./docs/guides/monitoring.md) | Production Prometheus + Grafana setup, metrics, and alerting |
| [Kubernetes Deployment Guide](./docs/guides/kubernetes.md) | Deploying and scaling the service on Kubernetes |
| [Architecture Overview](./docs/architecture.md) | Component breakdown and architectural design decisions |

## 🔍 Understanding Footprints

For a beginner-friendly guide explaining what Soroban footprints are, why they are required, and how this service simplifies the process, see [Understanding Soroban Footprints](./docs/guides/understanding-footprints.md).

## 🗄️ Caching Guide

For details on the Redis vs in-memory dual-backend strategy, TTL configuration, cache key structure, and when to use `DELETE /api/v1/cache`, see [docs/guides/caching.md](./docs/guides/caching.md).

## ⚠️ Error Handling Guide

For a full reference of error codes, HTTP status codes, response shapes, and retry recommendations, see [docs/guides/error-handling.md](./docs/guides/error-handling.md).

For an exhaustive dictionary mapping cryptic Soroban RPC host errors (storage errors, resource limits, auth traps, archival) to root-cause explanations and practical code fixes, consult the [Soroban Error Troubleshooting Handbook & FAQ](./docs/guides/error-troubleshooting-handbook.md).

## 📊 Monitoring Guide

For production monitoring setup (Prometheus + Grafana), available metrics, dashboard import, and alerting recommendations, see [docs/guides/monitoring.md](./docs/guides/monitoring.md).

## 🧩 Integration Guide

### Step 1: Build Transaction

```typescript
import * as StellarSdk from "@stellar/stellar-sdk";

const contract = new StellarSdk.Contract("CONTRACT_ID");
const tx = new StellarSdk.TransactionBuilder(account, { fee: "100" })
  .addOperation(contract.call("vote", ...args))
  .setTimeout(30)
  .build();

const xdr = tx.toXDR();
```

### Step 2: Simulate via Service

```typescript
const response = await fetch("http://localhost:3000/api/v1/simulate", {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ xdr, network: "testnet" }),
});

const { footprint, cost } = await response.json();
```

### Step 3: Assemble Final Transaction

```typescript
// Use footprint to build SorobanDataBuilder
const sorobanData = new StellarSdk.SorobanDataBuilder()
  .setFootprint(footprint.readOnly, footprint.readWrite)
  .build();

// Rebuild transaction with footprint
const finalTx = StellarSdk.TransactionBuilder.cloneFrom(tx, {
  sorobanData,
  fee: calculateFee(cost),
}).build();

// User signs and submits
finalTx.sign(keypair);
await server.sendTransaction(finalTx);
```

---

## 🔐 Security Considerations

- **Never commit `.env`** — Add it to `.gitignore`
- **Rotate secret keys** regularly
- **Use HTTPS** in production
- **Validate XDR inputs** to prevent injection attacks
- **Rate limit** the `/api/v1/simulate` endpoint
- **Sanitize errors** to avoid leaking internal details

To report a security vulnerability, please follow our [Security Policy](./SECURITY.md). Do not open a public issue.

---

## 🐛 Troubleshooting

### "RPC URL not configured for network"

**Solution:** Ensure your `.env` file has `TESTNET_RPC_URL` or `MAINNET_RPC_URL` set.

### "Transaction requires ledger entry restoration"

**Solution:** Some ledger entries have expired. Call `POST /api/v1/restore` with your transaction XDR, sign and submit the returned restoration transaction, and then re-simulate. See the [State Archival & Restoration Lifecycle Guide](./docs/guides/state-archival-and-restoration.md) for a step-by-step walkthrough.

### Simulation returns empty footprint

**Solution:** Verify your transaction XDR is valid and targets a deployed Soroban contract.

### Port already in use

**Solution:** Change `PORT` in `.env` or kill the process using `lsof -ti:3000 | xargs kill`.

---

## 📊 Performance Tips

- **Cache simulations** for identical XDRs
- **Batch requests** if simulating multiple transactions
- **Use connection pooling** for RPC calls
- **Monitor RPC latency** and switch providers if needed
- **Gzip compression** is enabled automatically for responses larger than `COMPRESSION_THRESHOLD` bytes (default: `1024`). Clients must send `Accept-Encoding: gzip`. Tune the threshold via the `COMPRESSION_THRESHOLD` environment variable — lower values compress more aggressively, higher values reduce CPU overhead for small payloads.

---

## 📋 Changelog

See [CHANGELOG.md](./CHANGELOG.md) for a full history of changes.

---

## 🤝 Contributing

Contributions are welcome! New contributors can follow the [Contributor Onboarding Walkthrough](./docs/contributing/onboarding-walkthrough.md) for a step-by-step path from clone to first merged PR, or see [CONTRIBUTING.md](./CONTRIBUTING.md) for the full reference covering fork/clone setup, local development, code style, commit format, PR process, and issue labels.

Check out [GitHub Issues](https://github.com/Mossad-esc/stellar-footprint-engine/issues) for ideas on where to start.

---

## 🚢 Deployment

Step-by-step guides for deploying to common platforms:

| Platform       | Guide                                                                              |
| -------------- | ---------------------------------------------------------------------------------- |
| Railway        | [docs/deployment.md#1-railway](./docs/deployment.md#1-railway)                     |
| Render         | [docs/deployment.md#2-render](./docs/deployment.md#2-render)                       |
| Fly.io         | [docs/deployment.md#3-flyio](./docs/deployment.md#3-flyio)                         |
| Bare VPS + PM2 | [docs/deployment.md#4-bare-vps-with-pm2](./docs/deployment.md#4-bare-vps-with-pm2) |
| Kubernetes     | [docs/guides/kubernetes.md](./docs/guides/kubernetes.md)                           |

See the full [Deployment Guide](./docs/deployment.md) for environment variable reference and health check configuration.

---

## 📝 Roadmap

- [ ] Add batch simulation endpoint
- [ ] Implement response caching with Redis
- [ ] Add Prometheus metrics
- [x] Support Futurenet
- [ ] Build OpenAPI/Swagger docs
- [x] Add deployment guide

See [GitHub Issues](https://github.com/Mossad-esc/stellar-footprint-engine/issues) for the full list.

---

## 📄 License

MIT License — see [LICENSE](LICENSE) for details.

---

## 🌟 Acknowledgments

- Built with [Stellar SDK](https://github.com/stellar/js-stellar-sdk)
- Powered by [Soroban RPC](https://soroban.stellar.org/)
- Inspired by the need for better Soroban DX

---

## 📞 Support

- **Issues:** [GitHub Issues](https://github.com/Mossad-esc/stellar-footprint-engine/issues)
- **Discussions:** [GitHub Discussions](https://github.com/Mossad-esc/stellar-footprint-engine/discussions)
- **Stellar Discord:** [stellar.org/community](https://stellar.org/community)

---

**Made with ❤️ for the Stellar/Soroban community**
