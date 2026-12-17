# Repository map

This page establishes peen as the knowledge index for the whole repository. Update it when major areas or workflows are added, renamed, or retired.

## Reporting application

- [`api_server.mjs`](../api_server.mjs) — Node API and report backend.
- [`web/`](../web/) — browser UI and report-specific client code.
- [`README.md`](../README.md) — startup, report URLs, configuration, data sync, and portable deployment instructions.
- [`start_all_servers.bat`](../start_all_servers.bat), [`start_api.bat`](../start_api.bat) — Windows launchers.
- [`database/`](../database/) — database scripts and notes; see its README and plan documents.
- [`portable_data/`](../portable_data/) — portable cache and mobile-transfer data workflows; see its README.

## Billing and data workflows

- [`consumer_growth_kwh_forecast/`](../consumer_growth_kwh_forecast/) — consumer growth and forecast reporting.
- [`FUBCS/`](../FUBCS/) — FUBCS application and supporting API, web, Android, desktop, shared contracts, architecture, and plans. Follow the nearest `AGENTS.md` before editing within this tree.
- [`tools/`](../tools/) — project utility scripts.
- [`sales feeder/`](../sales%20feeder/) and [`generated/`](../generated/) — feeder source workbooks and generated engineering data.
- Root-level `*.mjs` scripts — report-specific and operational workflows, including lifeline posting, delinquency, feeder reporting, route reporting, sync, and mobile transfer. The root README describes user-facing workflows.

## Operational and build files

- `BUILD_PORTABLE_PACKAGE.*`, `INSTALL.bat`, `CONFIGURE.bat`, `OPEN_REPORTS.bat`, `STOP_REPORTS.bat` — Windows packaging, setup, and operation.
- `server_settings.example.bat`, `package.json`, and `package-lock.json` — server configuration template and Node dependencies.
- `.workbook_build/` — workbook builder configuration and tooling.
- `outputs/`, `reports/`, `backups/`, and local spreadsheets or exports — generated or working artifacts; check the applicable workflow notes before treating them as canonical inputs.

## Wiki conventions

Use peen for repository-wide context and durable knowledge:

1. Add a focused Markdown note for a decision, system, workflow, or recurring issue.
2. Link it from this map or the home page, and link related notes to each other.
3. Include the affected files, behavior, rationale, and date when those details matter.
4. Keep sensitive credentials and private consumer data out of the wiki. Link only to safe local documentation or code.
5. When source code changes invalidate a note, update the note in the same work session.

Existing subsystem READMEs, plans, and change logs remain useful detailed references; peen should index and connect them rather than copy them wholesale.
