Real public Google Sheets responses, saved on 2026-11-09 with curl and no cookies.

- `*-htmlview.html`: `GET /spreadsheets/d/<id>/htmlview`, cut down to the title and the script that lists the visible tabs.
  - `resto-htmlview.html`: Resto Druid sheet `1mI5ObLHsXOSBxT_Oo_KmpJZn0pqP_FuCylweV4w9AO0`, 7 visible tabs.
  - `rogue-htmlview.html`: sheet `1NWKnSmYseruEUb06wOYbWHS6IxriHNd7E2fkBRBXxLY`, 2 tabs. One name is `Input\/Output` in the page.
  - `sample-htmlview.html`: Google's sample sheet `1BxiMVs0XRA5nFMdKvBdBZjgmUUqptlbs74OgvE2upms`, 1 tab.
- `resto-calculator.csv`: `export?format=csv&gid=844547072` (the Calculator tab).
- `resto-first-tab.csv`: `export?format=csv` with no gid (only the first tab, a text tab).
- `sample-class-data.csv`: `export?format=csv&gid=0` of the sample sheet.

Google answers `gviz` with a wrong tab name by returning the first tab with a 200, so the bot never reads a tab by name through `gviz`.
