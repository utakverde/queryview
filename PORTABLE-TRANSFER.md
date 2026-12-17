# Portable transfer package

`BUILD_PORTABLE_PACKAGE.bat` creates a timestamped ZIP that can be extracted and run from a folder on another Windows PC. It copies the complete project tree, Git repository, local SQLite/report data, generated files, spreadsheets, exports, connection settings, and installed Node dependencies. It includes portable Node.js and MySQL client runtimes.

## Move the project

1. Run `BUILD_PORTABLE_PACKAGE.bat` on a Windows PC with Node.js 22+, the MySQL command-line client, and the project's npm dependencies installed.
2. Copy the new `outputs/SAMELCO-II-Reports-Portable-*.zip` and its `.sha256.txt` file to the other PC.
3. Extract the ZIP to a writable folder, then run `INSTALL.bat`.
4. Press Enter to keep the copied settings and data. Type `Y` if the billing server or database names need to change.
5. Use `Configure SAMELCO II Reports` or the Database Settings page later to update connections.

The bundle preserves data under `portable_data`, `.report_cache`, `outputs`, and `generated`, as well as the rest of the repository's local files. The build creates a new timestamped ZIP and leaves previous packages untouched.

The package contains private connection settings and local report/export data. Transfer and store it accordingly.

MySQL and SQL Server databases remain external; the package preserves their connection settings but does not export their server-side rows. In particular, if the Membership replica is configured on `127.0.0.1`, it resides in the source PC's separate MySQL server. Back up and restore that database on the destination PC if its replica rows need to move, then enable/update the Membership replica connection in Database Settings. PEN Brain is a separate project and is not included.
