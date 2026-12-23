# Product Context: WorthIt

## Overview & scope
WorthIt is a Singapore property resale price tracker: HDB resale transactions (2017 → present, ~250,000) from data.gov.sg and
URA private property transactions (last ~5 years, ~130,000) in one SQLite database, with a web UI to explore prices, trends and
deal quality for any HDB town, postal code, street, MRT station or private project.
- HDB resale flats first; URA private property second; BTO launches as reference data.
- Past transactions only, not live listings. Values are indicative, not professional appraisals.

## Why This Project Exists
Singapore's HDB resale market is complex — prices vary by town, flat type, floor area, storey, lease remaining, and street. Buyers need a quick way to assess if an asking price is fair based on actual transaction data, not just agent estimates.

## Problems It Solves
1. **Information asymmetry**: Buyers lack easy access to comparable transaction data
2. **Manual research burden**: Checking individual transactions on data.gov.sg is slow and clunky
3. **Price context**: Raw transaction lists don't tell you if a price is good or bad relative to the market
4. **Geographic uncertainty**: Postal codes don't directly map to HDB "town" categories used in data

## How It Works — User Flow
1. User enters a **postal code**, **town name**, **district code** (D01–D28), **street**, **MRT station**, **private project name**, or **BTO project name**
2. If postal code: an HDB block shows sales in blocks within 500m; a condo opens its own page; any other building shows all sales within 800m
3. User can multi-select **flat types** (2 / 3 / 4 / 5+ RM) to filter results
4. The app displays:
   - **Area overview**: median prices, transaction volume, popular flat types
   - **Price trends**: dual-line chart (blue HDB + purple private) with 6m/1y/3y/5y % change
   - **Price distribution**: histogram of transaction prices
   - **Deal Score map**: color-coded markers (green=good value, red=premium) relative to nearby median
   - **Comparable transactions**: filterable/sortable table with floor, area, lease, $/sqft
5. For private properties: search by project name → project overview with district context
6. **Check My Price**: after a postal search (or from any transaction row), enter an asking price →
   0–100 Deal Score + fair-value range from storey-adjusted nearby comparables
7. **BTO projects**: search a BTO project name or browse `/bto` → flats, launch prices, BTO vs
   nearby-resale comparison; projects past their 5-year MOP also show their own resale transactions
8. URL routing: `/hdb/<town>`, `/hdb/<town>/<flat-type>`, `/district/<code>`, `/private/<project>`,
   `/postal/<code>`, `/street/<street>`, `/mrt/<station>`, `/compare/<a>-vs-<b>`, `/bto/<project>`, `/check/<postal>` — all
   shareable; street, station, check and non-HDB postal pages are kept out of search engines

## User Experience Goals
- **Instant**: Results appear within seconds
- **Visual**: Charts and maps make data intuitive
- **Actionable**: Clear metrics (Deal Score, percentiles) that inform buying decisions
- **Comprehensive**: Both HDB and private property coverage
- **Local**: Understands Singapore-specific geography (postal codes, towns, street abbreviations)