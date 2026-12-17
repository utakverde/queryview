# SAMELCO II Reports API and Web Client

Run `start_all_servers.bat`, then open <http://127.0.0.1:3001>. This single server provides the API, Tables, Graphs, Cash Flow, and Collection Monitoring pages.

The separate graph dashboard is available at `/visual-report` and uses the cached four-database bill-history summary.

The collection calendar and supplier-payment planner are available as a separate report at `/cash-flow`.

The Infotech Data Reports page includes a **BAPA Reports** tab at `/itdata#bapa-reports`. It lists all mother-meter accounts from `master_bm` across the four billing databases and counts distinct individual accounts from `master_bi` by Area and Book. Shared mother-meter routes are marked; office totals count individuals once and include unmatched individuals separately.

The rate-component allocation and reconciliation report is available at `/collection-components`.

The **Ninja VAT** sales report is available at `/ninja-vat`. Select an office and up to 24 bill months to review Regular and BAPA bills with EVAT distribution and other VAT amounts; the XLS export includes office and source summaries plus the full result set.

Collection Components displays the revised billing hierarchy from the supplied reference: Generation and Transmission, Distribution Revenue, Other Charges, Government Charges, Government Mandated Pass Through Charges, Universal Charges, FIT-All, REC Rate, and GEA-All. Items whose reference labels do not yet have a confirmed billing-column mapping are called out in the report.

Collector and bank collection performance is available at `/collector-report`.

Compromise agreement and promissory payment monitoring is available at `/compromise-agreement-monitoring`. Register an office, account number, promised amount, optional due date, and remarks; record partial or full payments to track the balance. Agreements and payment history are stored in the configured MySQL 8.4 ECPay audit database.

BAPA mother-meter versus individual-consumer loss analysis is available at `/loss-report`.

## Install On Another Windows PC

Run `BUILD_PORTABLE_PACKAGE.bat` on a Windows source PC. It creates a timestamped ZIP in `outputs/` containing the complete project/repository, local application data, saved connection settings, npm dependencies, and bundled Node.js/MySQL runtimes. Previous portable ZIPs are left untouched. See [PORTABLE-TRANSFER.md](PORTABLE-TRANSFER.md) for the transfer steps and database boundaries.

On the destination PC:

1. Copy the ZIP and its SHA-256 file to the destination PC, then extract it to a writable folder.
2. Run `INSTALL.bat` and press Enter to keep the copied settings and data.
3. Type `Y` at the prompt if you need to change the billing server or database names.
4. The installer creates Start, Stop, Open, and Configure shortcuts on the desktop.

Use **Configure SAMELCO II Reports** or the Database Settings page to update connections later. The package contains private connection settings and local report/export data; protect the ZIP accordingly. Server-side MySQL/SQL Server databases are not exported by this package.

## API

- `GET /api/health` checks server availability.
- `GET /api/catalog` lists configured databases and all available reports.
- `GET /api/bill-months` returns every available Regular/BAPA bill month across all four databases using a 24-hour cache.
- `GET /api/collection-components?from=YYYY-MM-DD&to=YYYY-MM-DD&database=all&group=all` returns paid-bill component and allocation summaries for a 26th-to-25th cycle.
- `GET /api/collector-report?from=YYYY-MM-DD&to=YYYY-MM-DD` returns collector and normalized bank collection shares across all four databases.
- `GET /api/loss-report?database=all&billMonth=MMYY` compares BAPA mother-meter and individual-consumer kWh by area and book.
- `GET /api/reports/{report-id}?database=dbsamelco` returns a report with columns, totals, and rows.

Report IDs: `area-address`, `monthly-growth`, `collection`, `area-billing`, `consumer-history`, `combined-history`, `payment-insights`, and `billing-cycle-detail`.

Most reports use read-only database access. Membership Posting at `/itdata#membership-posting` updates the selected fee items' payment date and OR in `membership.mempayments` after a preview. It accepts up to 50 items per batch and lets the operator choose a user from a billing office's `tblusers`. The selected billing user and each posting result are recorded in local SQLite and shown in recent posting batches. The Membership table uses MyISAM, so partial results are possible. The chosen user does not overwrite the row-level `mempayments.userid`, which may describe other fee items in the same application. The configured Membership MySQL user needs `UPDATE` permission for posting. Settings come from `consumer_growth_kwh_forecast/builder.config.json`.

### Lifeline paid posting

Under **Post verified Lifeline payments**, choose one `.xlsx` workbook, select its bill month, then enter the paid date and OR. Click **Verify and preview** to check all four offices. Use **Default bill month** for sheets without a Bill Month column. Late Bills, BAPA worksheets, accounts found in BAPA history, and accounts with multiple regular matches are excluded from posting. The preview includes all eligible accounts from that workbook and bill month, with up to 25,000 account numbers supported per month. Imported payments use each office’s NSLF collector, and bills in offices without exactly one NSLF user are blocked.

At `/lifeline-paid-posting`, generate the eligible zero-bill account list and select individual records, the visible page, or all matches in the current worksheet/search (maximum 5,000 per batch). Choose each included office's teller, the paid date, and one OR, then **Preview selected payments**. The preview reads live bills and shows ready, already-paid, and blocked accounts. **Post reviewed payments** uses those reviewed values; changed bills and existing payments are skipped. Previews expire after 10 minutes and can be executed once. The page shows per-account results and recent SQLite batch history with details and Excel export. Regular and BAPA individual bills use their respective billing tables.

Run `node lifeline_posting.test.mjs` to check posting eligibility, changed-record protection, duplicate submission handling, BAPA routing, and audit results using an in-memory test database.

### FUBCS Android transfer

Open `/itdata#mobile-transfer` to upload a FUBCS `database.db` from a file picker, inspect its SQLite integrity and table counts, and download a validated copy. Files are stored under `portable_data/mobile_transfer/`; only metadata is stored in the local reporting SQLite database. The 512 MB upload limit applies to both browser and USB transfers. Staging a file does not import its rows into billing MySQL.

For USB transfer, install Android Platform Tools (`adb`) on the computer running this report, connect and authorize the phone with USB debugging, then refresh the device list. Select the app profile and use **Download from phone** to copy its `Download/database.db` into the staging list or **Upload to phone** to copy a selected staged file to `Import/database.db`. The upload verifies the phone copy with SHA-256. The PowerRead profile uses `run-as com.powerread.mobile` and needs a debuggable APK. The legacy RAM profile uses the App Inventor external path. The Android app must export its data before a download can find `Download/database.db`. Set `ADB_EXE` if `adb` is not on `PATH`.

Reports are cached for 30 minutes in `.report_cache` and then refreshed in the background. Add `refresh=1` to a report API request when an immediate database refresh is required.

## Portable Collection Monitoring

Collection Monitoring stores completed live-MySQL results and the bill-month catalog in `portable_data/reporting_cache.sqlite`. Repeated requests load from SQLite, stale snapshots display immediately while live data refreshes in the background, and saved filter combinations remain available if MySQL is temporarily unavailable. New filter combinations still require the configured live MySQL source.

## Running On Another Server

The application can run from another Windows server when Node.js 22+ and the MySQL command-line client are installed. Copy the project folder, copy `server_settings.example.bat` to `server_settings.bat`, and update the database connection values. The launcher reads this private settings file automatically.

- `REPORT_HOST=127.0.0.1` allows access only on the server itself.
- `REPORT_HOST=0.0.0.0` allows LAN clients to connect; permit the selected `PORT` in Windows Firewall.
- `MYSQL_HOST` must be the live MySQL server hostname or IP, not `localhost`, when MySQL is on a different computer.
- `MYSQL_PORT`, `MYSQL_USER`, `MYSQL_PASSWORD`, and `MYSQL_EXE` override `builder.config.json`.
- `MYSQL_DATABASE_1` through `MYSQL_DATABASE_4` configure the MAIN, CATBALOGAN, BASEY, and VILLAREAL database/schema names without changing application source code.
- The MySQL account only needs read access to the four configured databases.

Portable SQLite is a cache, not a complete replacement for live MySQL. Previously generated filter combinations can load from `portable_data/reporting_cache.sqlite`; uncached filters and refreshes require the live database connection.

## Sync Remote Data To Local SQLite

After configuring `server_settings.bat`, run `sync_remote_data.bat`. It refreshes the bill-month catalog, all standard reports for all configured databases, and the latest completed Collection Components cycle. Every completed result is stored in `portable_data/reporting_cache.sqlite` for local/offline report loading.

To also save a specific Collection Monitoring selection:

```bat
sync_remote_data.bat 0826 2026-08-24 2026-09-02
```

Arguments are `BillMonth`, collection date from, and collection date to. Run the sync again whenever a fresh copy is needed. This copies aggregated report results, not raw consumer-level MySQL tables.

## Set Up From Git

Copy `consumer_growth_kwh_forecast/builder.config.example.json` to `consumer_growth_kwh_forecast/builder.config.json` before starting the server. Configure your database connection locally using `CONFIGURE.bat` or `server_settings.bat`. Private configuration files are excluded from Git. Run `npm install` to install the SQL Server driver. The optional SQL Server connection is configured in Settings and exposes its selected databases in the Infotech Data SQL workspace.

For the workbook builder, copy `.workbook_build/builder.config.example.json` to `.workbook_build/builder.config.json`.

Consumer spreadsheets, SQLite databases, SQL exports, generated feeder data, and report outputs are excluded from this repository. Restore these separately from your private local data. To rebuild `generated/feeder-engineering.json`, place the feeder workbooks in `sales feeder/`, install `pandas` and `pyxlsb`, and run `python tools/build_feeder_dataset.py`. Build the portable Windows package after restoring this dataset.
