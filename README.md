# Coreza Trading Automation Platform

![Open Source](https://img.shields.io/badge/Open%20Source-AGPL--3.0-success)
![License](https://img.shields.io/badge/license-AGPL--3.0-blue.svg)
![Node](https://img.shields.io/badge/node-%3E%3D18.0.0-brightgreen.svg)
![TypeScript](https://img.shields.io/badge/TypeScript-5.4-blue.svg)
[![GitHub Repo stars](https://img.shields.io/github/stars/Coreza-io/coreza?style=social)](https://github.com/Coreza-io/coreza/stargazers)
[![Sponsor Coreza](https://img.shields.io/badge/Sponsor-Coreza-ff69b4?logo=github-sponsors&logoColor=white)](https://github.com/sponsors/Coreza-io)
[![Discord](https://img.shields.io/badge/Discord-Join%20Community-5865F2?logo=discord&logoColor=white)](https://discord.gg/uza3mSuwc)

An advanced, open-source trading platform that combines powerful workflow automation with institutional-level security. Built for traders, by traders - featuring multi-broker integration, real-time market data, technical analysis, and visual workflow orchestration.

**Current trading support:** Coreza supports spot trading only. Futures trading is not supported on any broker.

## 🌟 What Makes Coreza Different

- **Visual Workflow Builder**: Design complex trading strategies without code using our intuitive node-based editor
- **Multi-Broker Support**: Trade seamlessly across Alpaca, Dhan, and more brokers from a single platform
- **Enterprise Security**: Bank-grade AES-256-GCM encryption and Row Level Security for credential management
- **Real-Time Analytics**: Live market data, technical indicators, and risk management in one unified interface
- **100% Open Source**: Fully transparent codebase under AGPL-3.0 - audit, customize, and extend freely

## 📺 Introduction Video

<a href="https://www.youtube.com/watch?v=QQSBB3aKPKM">
  <img src="docs/assets/coreza-intro-thumbnail.png" alt="Coreza Introduction Video" width="480">
</a>

## Scheduler

<img width="1915" height="1036" alt="Scheduler" src="https://github.com/user-attachments/assets/8cbb443e-d220-48c3-8aa7-3bce7186251c" />

## Stream

<img width="1911" height="1032" alt="stream" src="https://github.com/user-attachments/assets/91e826e9-1272-449d-bdcd-18b39ea22f7a" />

## Backtest

<img width="1912" height="1080" alt="Backtest" src="https://github.com/user-attachments/assets/43018d86-b282-4277-802c-1f58080659fc" />

## 🚀 Quick Start

Install Coreza locally with the browser-based setup wizard. You do not need to manually create a Supabase project, generate an access token, copy API keys, register an OAuth application, or edit environment files.

### 1. Prerequisites

- [Git](https://git-scm.com/downloads)
- [Node.js](https://nodejs.org/) with npm (Node.js 22 LTS recommended)
- [Redis](https://redis.io/docs/latest/operate/oss_and_stack/install/install-redis/) installed and available locally (or configured Redis endpoints)
- A [Supabase account](https://supabase.com/dashboard)
- Internet access and a web browser
- [VS Code](https://code.visualstudio.com/) (optional; recommended for integrated service terminals)

### 2. Clone and run setup

```bash
git clone https://github.com/Coreza-io/coreza.git
cd coreza
node setup/setup.js --wizard
```

Run the command in VS Code's integrated terminal if you want Coreza to start in that same editor window.

### 3. Follow the browser wizard

1. **Connect Supabase:** approve the temporary setup token's account access, sign in to Supabase, and paste the verification code into the wizard.
2. **Choose project:** select an existing project or approve creation of a new one. Review the organization, region, quota and possible charges before creating resources.
3. **Configure database:** enter and confirm a new database password, or supply the current password for an existing project. Save it in your password manager. If adopting an existing database with encrypted credentials, the original Coreza encryption key may also be required.
4. **Finish setup:** Coreza installs dependencies, retrieves Supabase keys, configures environment files, applies and verifies database migrations, prepares Redis and starts the services.

### 4. Start trading workflows

Coreza automatically opens [http://localhost:8080](http://localhost:8080) (or the configured frontend port) after startup checks pass.

- **Inside VS Code:** the bundled local terminal bridge is installed automatically if needed. The frontend runs in your original terminal; backend and market-stream run in two new integrated terminals in the same window. VS Code may ask for one-time workspace authorization.
- **Outside VS Code:** Coreza opens three separate service terminals (CMD on Windows, supported native terminals on macOS/Linux).

If Redis cannot start or VS Code requires extension activation/reload, follow the startup instructions shown by setup. Installation remains complete even if automatic service startup fails.

After setup, revoke the named temporary token shown by the wizard or terminal in [Supabase access tokens](https://supabase.com/dashboard/account/tokens). Keep your database password and encryption key secure. See the [setup guide](docs/SETUP.md) for details.

### Start Coreza again

You do not need to repeat Supabase setup for everyday use:

```bash
node setup/setup.js --start-services
```

To install without launching services, run `node setup/setup.js --wizard --no-start`.

## 🛠️ Technology Stack

### Backend

- **Runtime & framework**: Node.js 18+, Express, TypeScript 5.4
- **Execution & messaging**: BullMQ workers, ioredis, ws
- **Validation & contracts**: Zod
- **AI orchestration**: LangChain-powered agent tooling
- **Platform services**: Supabase JavaScript client

### Frontend

- **Core app**: React 18, TypeScript 5, Vite 5
- **Styling & UI system**: Tailwind CSS 3, shadcn/ui on Radix UI
- **State, routing, and async data**: Zustand, React Router, TanStack Query
- **Interaction & forms**: framer-motion, React Hook Form

### Data Visualization & Editors

- **Financial charting**: TradingView Lightweight Charts
- **Dashboard charting**: Recharts
- **Workflow editor**: xyflow / React Flow
- **Iconography**: Lucide React

### Data & Infrastructure

- **Core data platform**: Supabase (PostgreSQL, Auth, Row Level Security)
- **Queue and state transport**: Dual Redis topology (`REDIS_QUEUE_URL` for BullMQ, `REDIS_CACHE_URL` for cache/state)
- **Deployment/runtime tooling**: Docker Compose
- **Observability (optional stack)**: Prometheus + Grafana

### Security

- **Credential protection**: AES-256-GCM encryption for broker/API secrets
- **Auth/session model**: JWT auth (global token checks without per-request DB lookups)
- **Data isolation**: Supabase Row Level Security policies
- **Key handling**: User-scoped encryption keys derived in the backend from `COREZA_ENCRYPTION_KEY`

## ✨ Core Features

- **Multi-broker support** (Alpaca, Biance, more coming)
- **Real-Time Market Data & Streaming**
- **Technical indicators** (RSI, MACD, Bollinger Bands, etc.)
- **Workflow automation** Visual Workflow & Strategy Builder
- **Risk management** tools

## 💡 Why Open Source?

Coreza is built in the open to give traders and firms full control of their automation stack:

- **Transparency by default**: Inspect, audit, and verify every component of the platform
- **Security-first**: AGPL-3.0 ensures improvements to credential handling remain shared with the community
- **Community velocity**: Shared workflows, connectors, and strategies accelerate what everyone can build

## 🛠️ Advanced Setup

The browser wizard is the recommended installation path. Manual PAT or OAuth authentication, terminal/headless setup, custom Redis configuration, environment variables, existing-project maintenance and the Windows standalone launcher are covered in the [detailed setup guide](docs/SETUP.md).

## 📁 Project Structure

```
coreza/
├── src/                    # Frontend React application
├── coreza-backend/         # Backend Node.js application
├── supabase/              # Supabase configuration & migrations
├── setup/                 # Setup and validation scripts
├── docs/                  # Documentation
└── tests/                 # Test suites
```

## 📖 Documentation

- [Setup Guide](docs/SETUP.md) - Detailed setup instructions
- [Troubleshooting](docs/TROUBLESHOOTING.md) - Common issues and solutions
- [Deployment Guide](docs/DEPLOYMENT.md) - Production deployment
- [Security Guide](docs/SECURITY.md) - Security best practices
- [Self-Hosting Guide](docs/SELF_HOSTING.md) - Host Coreza yourself

## 🤝 Contributing

1. Fork the repository
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request
6. Follow our [Code of Conduct](CODE_OF_CONDUCT.md) in all interactions

## License

Coreza Community Edition is open-source software licensed under the GNU Affero General Public License v3.0 only.

You may use, modify, and distribute Coreza under the terms of AGPL-3.0.

If you modify Coreza and make it available to users over a network, you must make the corresponding source code available under AGPL-3.0.

Commercial licenses may be available for companies that need private modifications, proprietary distribution, embedding, white-labeling, or enterprise use outside AGPL obligations.

See the [LICENSE](LICENSE) file for details.

## 🆘 Support

- **Documentation**: Check our comprehensive docs in `/docs`
- **Issues**: Report bugs via GitHub Issues using our templates
- **Community**: Join [GitHub Discussions](https://github.com/Coreza-io/coreza/discussions) or our community channels
- **Sponsor**: Support ongoing development via [GitHub Sponsors](https://github.com/sponsors/Coreza-io)
- **Discord**: Real-time chat for contributors and operators (community invite available)

---

**⚠️ Security Notice**: This platform handles financial data and trading credentials. Always:

- Keep your encryption keys secure
- Use HTTPS in production
- Regularly update dependencies
- Review access permissions

## ⚠️ Disclaimer

Coreza is provided for **educational and research purposes only**. It is open-source software distributed AS-IS, without warranty of any kind. Do not trade with money you cannot afford to lose. **You use Coreza entirely at your own risk**—the maintainers, contributors, and affiliates accept no responsibility for financial losses, missed trades, broker outages, data errors, or other damages resulting from its use.

Always backtest and paper-trade strategies extensively before connecting to any live brokerage account. Past performance of any strategy, indicator, or backtest output does not guarantee future returns. Trading equities, futures, options, and crypto involves substantial risk of loss and is not suitable for every investor. You are solely responsible for complying with applicable laws, tax rules, and broker terms in your jurisdiction.

Happy trading! 🚀
