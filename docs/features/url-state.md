# URL Query Parameter State Contract

Feature-level design and synchronization contract for dashboard URL state, extending [`docs/frontend-architecture.md`](../frontend-architecture.md).

## Synchronization Contract

The frontend dashboard synchronizes its active view state (selected date, active navigation tab, active terrarium enclosure, settings subpage, and section) with the browser's URL query parameters. This allows for deep-linking, refresh persistence, and back/forward browser history navigation.

- **Query Parameters**:
  - `tab`: The active panel: `tab-overview`, `tab-timeline`, `tab-trends`, `tab-reports`, or `tab-settings`. Legacy `tab-report` resolves to Overview, and `tab-observations`/`tab-uploads` resolve to Timeline (Uploads selects that source).
  - `date`: A real calendar day in `YYYY-MM-DD` format. Omitting the parameter opens today. An
    empty or invalid explicit date keeps the last valid day, names that day in the warning and
    corrects the current history entry without changing the requested enclosure or source filters.
    Clearing the header picker restores its prior value before any draft prompt or data request.
  - `terrarium`: The active terrarium enclosure ID (e.g., `terrarium-a` or `terrarium-b`).
  - `reportScope`: The explicit report enclosure/reference-zone ID, only while `tab=tab-reports`. Without it Reports defaults to the header enclosure; an unknown explicit ID remains explicit and blocks generation. Selecting a reference zone does not change `terrarium` or the animal picker. See [Reports](reports-workspace.md).
  - `settings`: The active settings subpage ID when on the settings tab (e.g., `setup-hardware`, `timelapse-capture`, `residents-care`, `environmental-setup`, `bioactive-inventory`, `data-support`).
  - `section`: The active settings section anchor ID.

- **State Synchronization (`syncStateToUrl`)**:
  - Automatically invoked on user interactions (switching tabs, selecting dates, or changing terrariums).
  - Uses `history.pushState` (or `history.replaceState` when requested) to append the query parameters to the URL dynamically without reloading the page.
  - Leaving Reports removes `reportScope`; one navigation produces one history entry. Back/Forward restores report scope without generating a report and invalidates pending/results from a different scope or workspace.

- **URL Loading (`loadStateFromUrl`)**:
  - Triggered on page load (`DOMContentLoaded`) and on browser navigation events (`popstate`).
  - Re-parses the URL search parameters and programmatically switches tabs, updates the active calendar date and switcher dropdown, applies the active theme, and triggers lazy-loaded data fetching.
