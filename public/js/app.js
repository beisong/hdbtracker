/**
 * WorthIt — Main App Logic (Area Market Overview)
 */

// Thrown to stop opening a page once something newer was opened (App._navigate)
const SUPERSEDED = Symbol('superseded');

const App = {
  selectedFlatTypes: new Set(),
  currentTown: null,
  currentPostalCode: null, // set when search was a postal code; drives /postal/<code> URL
  currentStreet: null,     // road name fallback for area-overview when no lat/lng available
  pinnedBlock: null,       // block number pinned to top for postal code searches
  allTransactions: [],
  lastResolvedData: null,
  // Autocomplete state
  _acItems: [],
  _acIndex: -1,
  _acDebounce: null,

  /** GA4 custom event tracking helper */
  track(name, params = {}) {
    if (typeof gtag === 'function') gtag('event', name, params);
  },


  async init() {
    Charts.initDefaults();
    this.initTheme();
    this.setupEventListeners();
    this.setupTransactionFilters();

    // Towns feed autocomplete and /hdb/<town> routing. _townsReady resolves once they arrive —
    // possibly after a retry, since the API machine can take ~5–8s to wake from auto-stop.
    this._townsLoaded = false;
    let resolveTowns;
    this._townsReady = new Promise(r => { resolveTowns = r; });
    this._towns = this._towns || [];
    this._districts = this._districts || [];

    const applyStatus = (status) => {
      if (status.total_transactions === 0) return false;
      if (status.latest_month) {
        document.getElementById('last-updated').textContent = `Data as of ${this.formatMonth(status.latest_month)}`;
      }
      return true;
    };
    const applyTowns = (townsData) => {
      this._towns = townsData.towns || [];
      this._districts = townsData.districts || [];
      this._townsLoaded = true;
      resolveTowns();
    };

    // Small, dismissible, retryable notice — never blocks the page (unlike showError()).
    const removeNotice = () => document.getElementById('init-notice')?.remove();
    const showNotice = (message, onRetry) => {
      removeNotice();
      const el = document.createElement('div');
      el.id = 'init-notice';
      el.setAttribute('role', 'status');
      el.className = 'fixed top-20 left-1/2 -translate-x-1/2 z-50 w-[calc(100%-2rem)] max-w-md flex items-center gap-3 bg-white dark:bg-dark-800 border border-amber-500/30 text-amber-700 dark:text-amber-300 px-4 py-3 rounded-xl shadow-lg text-sm';
      const text = document.createElement('span');
      text.className = 'flex-1';
      text.textContent = message;
      const retry = document.createElement('button');
      retry.type = 'button';
      retry.className = 'px-3 py-1 rounded-lg bg-brand-600 text-white text-xs font-medium hover:bg-brand-500 transition-colors';
      retry.textContent = 'Retry';
      retry.addEventListener('click', () => onRetry());
      const close = document.createElement('button');
      close.type = 'button';
      close.className = 'text-gray-400 hover:text-gray-600 dark:hover:text-gray-200';
      close.setAttribute('aria-label', 'Dismiss');
      close.textContent = '×';
      close.addEventListener('click', removeNotice);
      el.appendChild(text);
      el.appendChild(retry);
      el.appendChild(close);
      document.body.appendChild(el);
    };

    let statusOk = false;
    let inflight = null;
    // Re-fetch whatever failed (shared by the auto-retry and the Retry button);
    // resolves true when everything has loaded.
    const retryFailed = () => inflight || (inflight = (async () => {
      const [s, t] = await Promise.allSettled([
        statusOk ? null : API.getStatus(),
        this._townsLoaded ? null : API.getTowns(),
      ]);
      if (!statusOk && s.status === 'fulfilled') statusOk = applyStatus(s.value);
      if (!this._townsLoaded && t.status === 'fulfilled') applyTowns(t.value);
      return this._townsLoaded && statusOk;
    })().finally(() => { inflight = null; }));
    const failMessage = 'Some data is still loading — the server may be waking up.';
    const onRetryClick = async () => {
      showNotice('Retrying…', onRetryClick);
      if (await retryFailed()) removeNotice();
      else showNotice(failMessage, onRetryClick);
    };

    this.setLoadingProgress(20);
    // Run both API calls in parallel; a failure in either is non-fatal.
    const [statusRes, townsRes] = await Promise.allSettled([API.getStatus(), API.getTowns()]);
    this.setLoadingProgress(100);

    if (statusRes.status === 'fulfilled') {
      if (statusRes.value.total_transactions === 0) {
        this.showError('No transaction data found. Please run the download script first.');
        return;
      }
      statusOk = applyStatus(statusRes.value);
    } else {
      console.error('Init error (status):', statusRes.reason);
    }
    if (townsRes.status === 'fulfilled') applyTowns(townsRes.value);
    else console.error('Init error (towns):', townsRes.reason);

    // Dismiss overlay immediately — no artificial delay
    const overlay = document.getElementById('loading-overlay');
    overlay.classList.add('loading-fade-out');
    setTimeout(() => overlay.style.display = 'none', 500);

    if (!statusOk || !this._townsLoaded) {
      showNotice(failMessage, onRetryClick);
      // One automatic retry after ~3s; afterwards the notice's Retry button takes over.
      setTimeout(async () => {
        if (this._townsLoaded && statusOk) return;
        if (await retryFailed()) removeNotice();
      }, this._initRetryDelayMs ?? 3000);
    }

    try {
      // Listen for back/forward navigation
      window.addEventListener('popstate', () => this._onPopState());
      // Handle URL-based routing (e.g. /hdb/bedok, /private/sky-habitat).
      // A /hdb/<town> route waits for towns inside handleUrlRoute().
      await this.handleUrlRoute();
    } catch (err) {
      console.error('Routing error:', err);
    }
  },

  /** Back or Forward */
  async _onPopState() {
    // Track SPA pageview for back/forward navigation in Google Analytics
    if (typeof gtag === 'function') gtag('event', 'page_view', { page_path: window.location.pathname });
    await this.handleUrlRoute(null); // the page it interrupted was left: don't reopen it if this fails
  },

  /** Read URL path and trigger appropriate search */
  handleUrlRoute(interrupted = this._loading) {
    const { pathname, search } = window.location; // kept, so that reopening doesn't read an address opened since
    return this._navigate(latest => this._openRoute(latest, pathname, search), null, interrupted);
  },

  async _openRoute(latest, path, queryString) {
    const address = window.location.pathname;
    this._checkLink = null;

    // /compare/<a>-vs-<b>[-vs-<c>][/<flat-type>] — side-by-side town comparison
    const cmp = this.parseCompareRoute(path);
    if (cmp) {
      // Opened before /api/towns has answered (cold API, see init()) — wait for the town list
      // rather than falling through. _townsReady only exists once init() loads towns lazily.
      if (!this._townsLoaded && this._townsReady) {
        await latest(this._townsReady);
        if (window.location.pathname !== address) return; // the address changed meanwhile
      }
      const towns = cmp.slugs.map(s => this._townFromSlug(s));
      if (towns.every(Boolean)) {
        await latest.handOver(() => this.loadCompare(towns, cmp.flatType));
        return;
      }
    }

    // /hdb/<town-slug> and /hdb/<town-slug>/<flat-type>
    const hdbMatch = path.match(/^\/hdb\/([^/]+)(?:\/([^/]+))?$/);
    if (hdbMatch) {
      const slug = hdbMatch[1];
      const ftSlug = hdbMatch[2];
      // Try to match slug to a known town
      const townSlug = slug.toUpperCase().replace(/-/g, ' ');
      // Opened before /api/towns has answered (cold API) — wait for it rather than falling through
      if (!this._townsLoaded && this._townsReady) {
        await latest(this._townsReady);
        if (window.location.pathname !== address) return; // the address changed meanwhile
      }
      const town = (this._towns || []).find(t =>
        t === townSlug ||
        t.replace(/[^A-Z0-9]/g, ' ') === townSlug.replace(/[^A-Z0-9]/g, ' ') ||
        t.toLowerCase().replace(/[^a-z0-9]+/g, '-') === slug
      );
      if (town) {
        // Pre-select a flat type if the URL specifies one (drives /hdb/<town>/<flat-type>)
        const FT_BY_SLUG = { '2-room': '2 ROOM', '3-room': '3 ROOM', '4-room': '4 ROOM', '5-room': '5 ROOM' };
        this.selectedFlatTypes.clear();
        if (ftSlug && FT_BY_SLUG[ftSlug]) this.selectedFlatTypes.add(FT_BY_SLUG[ftSlug]);
        this._updateFlatTypeUI();
        document.getElementById('search-input').value = town.replace(/\w\S*/g, w => w.charAt(0) + w.slice(1).toLowerCase());
        await latest.handOver(() => this.search());
        return;
      }
    }

    // /mrt/<station-slug> — sales around an MRT station
    const mrtMatch = path.match(/^\/mrt\/([^/]+)$/);
    if (mrtMatch) {
      await latest(MrtNearest.load());
      if (window.location.pathname !== address) return;
      const station = MrtNearest.mrtStations().find(s => this._slugify(s.name) === mrtMatch[1].toLowerCase());
      if (!station) { this.showAlert('MRT station not found.'); return false; }
      document.getElementById('search-input').value = `${station.name} MRT`;
      await latest.handOver(() => this.search());
      return;
    }

    // /street/<street-slug> — sales around a street
    const streetMatch = path.match(/^\/street\/([^/]+)$/);
    if (streetMatch) {
      document.getElementById('search-input').value = streetMatch[1].replace(/-+/g, ' ').replace(/\b\w/g, c => c.toUpperCase());
      await latest.handOver(() => this.search({ street: streetMatch[1] }));
      return;
    }

    // /check — tool landing: prompt for a postal code
    if (path === '/check') {
      this._shownAddress = path; // the page on screen stays, under this address
      const input = document.getElementById('search-input');
      input.placeholder = 'Enter a postal code to check a price...';
      input.focus();
      return;
    }

    // /check/<6-digit code>?price=685000 — postal search + auto-run price check
    const checkMatch = path.match(/^\/check\/(\d{6})$/);
    if (checkMatch) {
      const priceParam = new URLSearchParams(queryString).get('price');
      // Written the one way this page writes it, in place, so a check or Back never reopens this link:
      // no price to check is the block's /postal page; extra parameters (fbclid, utm_…) and "685k" are dropped
      const price = this.parsePrice(priceParam);
      const address = price ? `/check/${checkMatch[1]}?price=${price}` : `/postal/${checkMatch[1]}`;
      if (window.location.pathname + window.location.search !== address) history.replaceState({ type: price ? 'check' : 'postal', path: address }, '', address);
      document.getElementById('search-input').value = checkMatch[1];
      await latest.handOver(() => {
        const opening = this.search({ checkPrice: price });
        // A page its own search opens that isn't its check replaces it (updateSeoForSearch)
        if (price) this._checkLink = { address, nav: this._loading };
        return opening;
      });
      return;
    }

    // /postal/<6-digit code>
    const postalMatch = path.match(/^\/postal\/(\d{6})$/);
    if (postalMatch) {
      document.getElementById('search-input').value = postalMatch[1];
      await latest.handOver(() => this.search());
      return;
    }

    // /district/<code>
    const distMatch = path.match(/^\/district\/(\d{1,2})$/);
    if (distMatch) {
      const code = distMatch[1].padStart(2, '0');
      document.getElementById('search-input').value = `D${code}`;
      await latest.handOver(() => this.search());
      return;
    }

    // /bto — launch index (dispatches directly; no "search" concept for a listing)
    if (path === '/bto') {
      await latest.handOver(() => this.renderBtoIndex());
      return;
    }

    // /bto/<project-slug> — resolve the exact project server-side first (mirrors /private/<slug>).
    // A de-slugged guess can't recover "@", "&", "(PHASE 1)" or apostrophes, and /api/resolve
    // only exact-matches BTO keys, so search() is just the fallback for slugs that don't round-trip.
    const btoMatch = path.match(/^\/bto\/(.+)$/);
    if (btoMatch) {
      if (await this._openBtoBySlug(btoMatch[1], latest)) return;
      const projectName = btoMatch[1].replace(/-/g, ' ');
      document.getElementById('search-input').value = projectName.replace(/\w\S*/g, w => w.charAt(0) + w.slice(1).toLowerCase());
      await latest.handOver(() => this.search());
      return;
    }

    // /private/<project-slug> — resolve the exact project server-side first. A text search on
    // the de-slugged name picks the wrong project when names overlap (ECO vs ECOPOLITAN) and
    // can't recover punctuation (D'LEEDON, LIV @ MB).
    const privMatch = path.match(/^\/private\/(.+)$/);
    if (privMatch) {
      const slug = privMatch[1];
      try {
        const data = await latest(API.getPrivateProjectOverviewBySlug(slug));
        if (data.found) {
          document.getElementById('search-input').value = data.project.project;
          this._showPrivateProject(data, '', null, null);
          return;
        }
      } catch (err) {
        if (err === SUPERSEDED) throw err;
        console.error('Private slug lookup failed:', err);
      }
      // Fallback: search as a project name (replace hyphens with spaces)
      const projectName = slug.replace(/-/g, ' ');
      document.getElementById('search-input').value = projectName.replace(/\w\S*/g, w => w.charAt(0) + w.slice(1).toLowerCase());
      await latest.handOver(() => this.search());
      return;
    }

    // /?q=<query> — search parameter
    const q = new URLSearchParams(queryString).get('q');
    if (q) {
      document.getElementById('search-input').value = q;
      await latest.handOver(() => this.search());
    } else this._shownAddress = path + queryString; // opens nothing: the page on screen stays, under this address
  },

  /** Open a BTO project by its exact slug; returns false (nothing rendered) when no project matches */
  async _openBtoBySlug(slug, latest) {
    try {
      const data = await latest(API.getBtoProjectOverviewBySlug(slug));
      if (!data || data.error) return false;
      document.getElementById('search-input').value = data.display_name || data.project;
      this._showBtoProject(data);
      return true;
    } catch (err) {
      if (err === SUPERSEDED) throw err;
      console.error('BTO slug lookup failed:', err);
      return false;
    }
  },

  _showBtoProject(data) {
    this.currentTown = null;
    this.pinnedBlock = null;
    this.currentPostalCode = null;
    this.lastResolvedData = { lat: data.lat || null, lng: data.lng || null, town: data.town, projectName: data.project, isBto: true };
    this.renderBtoResults(data);
  },

  /** Show a private project overview; lat/lng override the project's own coordinates (postal lookups) */
  _showPrivateProject(data, suffix, lat, lng) {
    this.currentTown = null;
    this.pinnedBlock = null;
    this.currentPostalCode = null;
    this.lastResolvedData = {
      lat: lat ?? data.coordinates?.lat ?? null,
      lng: lng ?? data.coordinates?.lng ?? null,
      town: null,
      projectName: data.project?.project,
      isPrivate: true,
    };
    this.renderPrivateResults(data, suffix);
  },

  /** Update the browser URL and document meta tags after a search */
  updateSeoForSearch(type, data, checkingPrice = false) {
    const baseUrl = 'https://worthit.canlah.app';
    let path = '/';

    if (type === 'hdb' && data?.town) {
      if (this.currentPostalCode) {
        path = `/postal/${this.currentPostalCode}`;
      } else {
        const slug = data.town.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        // Single flat-type selection → dedicated /hdb/<town>/<flat-type> URL (indexable + shareable)
        const FT_SLUG = { '2 ROOM': '2-room', '3 ROOM': '3-room', '4 ROOM': '4-room', '5 ROOM': '5-room' };
        const ftSlug = this.selectedFlatTypes.size === 1 ? FT_SLUG[[...this.selectedFlatTypes][0]] : null;
        path = ftSlug ? `/hdb/${slug}/${ftSlug}` : `/hdb/${slug}`;
      }
    } else if (type === 'district' && data?.district) {
      path = `/district/${data.district}`;
    } else if (type === 'private' && data?.project) {
      const slug = data.project.project.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      path = `/private/${slug}`;
    } else if (type === 'bto' && data?.project) {
      const slug = (data.display_name || data.project).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      path = `/bto/${slug}`;
    } else if (type === 'mrt' && data?.name) {
      path = `/mrt/${this._slugify(data.name)}`;
    } else if (type === 'postal' && data?.postal) {
      path = `/postal/${data.postal}`;
    } else if (type === 'street' && data?.slug) {
      path = `/street/${data.slug}`;
    } else if (type === 'bto-index') {
      path = '/bto';
    } else if (type === 'compare' && data?.path) {
      path = data.path;
    }

    // Update browser URL (no reload)
    const currentPath = window.location.pathname + window.location.search;
    // A price check on this block keeps its /check address, titled by the check (_checkTitle) once it starts
    const keepCheck = checkingPrice && path === `/postal/${this.currentPostalCode}` && window.location.pathname === `/check/${this.currentPostalCode}`;
    // A /check link's own search opened this: replace the link, so Back doesn't reopen it
    const fromCheckLink = this._checkLink?.address === currentPath && this._checkLink.nav === this._loading;
    this._checkLink = null;
    if (keepCheck) {
      document.title = 'Check My Price | WorthIt';
    } else if (currentPath !== path) {
      history[fromCheckLink ? 'replaceState' : 'pushState']({ type, path }, '', path);
      // Track SPA pageview in Google Analytics
      if (typeof gtag === 'function') gtag('event', 'page_view', { page_path: path });
    }
    this._shownAddress = keepCheck ? currentPath : path;

    this._updateLink('canonical', baseUrl + path);
    this._updateOgMeta('og:url', baseUrl + path);
    if (!keepCheck) this._applySeoMetadata(path);
  },

  /**
   * Title + description come from /api/seo/metadata — the exact values bots get from the edge
   * function — so a crawler that runs JS sees the same title as one that doesn't. Skipped if
   * the user has navigated on (e.g. a price check pushed /check/...) before the response lands.
   */
  async _applySeoMetadata(path) {
    try {
      const meta = await API.getSeoMetadata(path);
      if (window.location.pathname !== path || !meta?.title) return;
      document.title = meta.title;
      if (meta.description) this._updateMeta('description', meta.description);
      if (meta.canonical) this._updateLink('canonical', meta.canonical);
      this._updateOgMeta('og:title', meta.og_title || meta.title);
      this._updateOgMeta('og:description', meta.og_description || meta.description || '');
    } catch (err) {
      console.warn('SEO metadata fetch failed:', err.message);
    }
  },

  _updateMeta(name, content) {
    let el = document.querySelector(`meta[name="${name}"]`);
    if (el) el.setAttribute('content', content);
  },

  _updateOgMeta(property, content) {
    let el = document.querySelector(`meta[property="${property}"]`);
    if (el) el.setAttribute('content', content);
  },

  _updateLink(rel, href) {
    let el = document.querySelector(`link[rel="${rel}"]`);
    if (el) el.setAttribute('href', href);
  },

  setupEventListeners() {
    // Valuation card — Check button + Enter in the price field
    document.getElementById('val-check-btn')?.addEventListener('click', () => this.submitValuation());
    document.getElementById('val-price-input')?.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') this.submitValuation();
    });

    // Flat type buttons — multi-select; ALL clears selection
    document.querySelectorAll('.flat-type-btn').forEach(btn => {
      btn.addEventListener('click', () => this._pressRoomButton(btn.dataset.value));
    });
    this._updateFlatTypeUI();

    // Search button
    document.getElementById('search-btn').addEventListener('click', () => { this.hideAc(); this.search(); });

    // Autocomplete: input, keyboard nav, blur
    const searchInput = document.getElementById('search-input');
    searchInput.addEventListener('input', () => this.onAcInput());
    searchInput.addEventListener('keydown', (e) => this.onAcKeydown(e));
    searchInput.addEventListener('blur', () => setTimeout(() => this.hideAc(), 200));
    searchInput.addEventListener('focus', () => {
      if (searchInput.value.trim().length >= 1) this.onAcInput();
      // On mobile, scroll the input into view after the keyboard opens (300ms delay)
      if (window.innerWidth < 640) setTimeout(() => searchInput.scrollIntoView({ behavior: 'smooth', block: 'center' }), 300);
    });

    // MRT toggle
    document.getElementById('mrt-toggle-btn').addEventListener('click', () => MrtOverlay.toggle(TransactionMap.map));

    // Theme toggle
    document.getElementById('theme-toggle').addEventListener('click', () => this.toggleTheme());

    // Share buttons
    document.getElementById('share-btn').addEventListener('click', () => this.share());
    document.getElementById('nav-share-btn').addEventListener('click', () => this.share());

    // GA4 Event 3: click_outbound — event delegation for Google Maps links in transactions
    document.getElementById('results-section').addEventListener('click', (e) => {
      const link = e.target.closest('a[href*="google.com/maps"]');
      if (link) {
        const row = link.closest('tr, .tx-card');
        const priceEl = row?.querySelector('.font-semibold, .text-lg');
        const isPrivate = row?.querySelector('[class*="purple"]') !== null;
        this.track('click_outbound', {
          address: link.textContent.trim().replace(/\s+/g, ' '),
          property_type: isPrivate ? 'private' : 'HDB',
        });
      }
    });

    // Floating "New Search" FAB — scroll to search + focus
    document.getElementById('new-search-fab').addEventListener('click', () => {
      const input = document.getElementById('search-input');
      input.value = '';
      input.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => input.focus(), 400);
    });

    // Feedback modal
    document.getElementById('feedback-btn').addEventListener('click', () => this.openFeedback());
    document.getElementById('feedback-close').addEventListener('click', () => this.closeFeedback());
    document.getElementById('feedback-cancel').addEventListener('click', () => this.closeFeedback());
    document.getElementById('feedback-backdrop').addEventListener('click', () => this.closeFeedback());
    document.getElementById('feedback-form').addEventListener('submit', (e) => {
      e.preventDefault();
      this.submitFeedback();
    });
  },

  _updateFlatTypeUI() {
    document.querySelectorAll('.flat-type-btn').forEach(b => {
      const val = b.dataset.value;
      if (val === 'ALL') {
        b.classList.toggle('active', this.selectedFlatTypes.size === 0);
      } else {
        b.classList.toggle('active', this.selectedFlatTypes.has(val));
      }
    });
  },

  // Each room button is a group of real flat types (keep in sync with FLAT_GROUPS in server/index.js).
  // selectedFlatTypes holds the group keys; the API only ever sees the expanded real types.
  ROOM_GROUPS: {
    '2 ROOM': ['1 ROOM', '2 ROOM'],
    '3 ROOM': ['3 ROOM'],
    '4 ROOM': ['4 ROOM'],
    '5 ROOM': ['5 ROOM', 'EXECUTIVE', 'MULTI-GENERATION'],
  },
  LANDED_TYPES: ['TERRACE', 'SEMI-DETACHED', 'DETACHED', 'STRATA TERRACE', 'STRATA SEMI-DETACHED', 'STRATA DETACHED'],

  _getFlatTypeParam() {
    return this.selectedFlatTypes.size === 0 ? 'ALL' : [...this.selectedFlatTypes].flatMap(g => this.ROOM_GROUPS[g]).join(',');
  },

  /** '5 ROOM' -> '5 Room+' (the group also covers Executive and 3Gen) */
  roomLabel(group) {
    return this._titleCase(group) + (group === '5 ROOM' ? '+' : '');
  },

  roomGroupOfHdb(flatType) {
    return Object.keys(this.ROOM_GROUPS).find(g => this.ROOM_GROUPS[g].includes(flatType)) || null;
  },

  /** Private units have no room count: group by floor area, cut-offs match estimateBedrooms(). Landed → 5 ROOM. */
  roomGroupOfPrivate(areaSqm, propertyType) {
    if (this.LANDED_TYPES.includes(propertyType)) return '5 ROOM';
    const a = parseFloat(areaSqm);
    if (isNaN(a)) return null;
    return a < 65 ? '2 ROOM' : a < 85 ? '3 ROOM' : a < 110 ? '4 ROOM' : '5 ROOM';
  },

  /** Card label for a private size group; landed (and rows without a group) fall back to the area estimate */
  privateSizeLabel(item) {
    const byGroup = { '2 ROOM': 'Studio/1-bed', '3 ROOM': '2-bed', '4 ROOM': '3-bed', '5 ROOM': '4-bed+' };
    return this.LANDED_TYPES.includes(item.property_type) || !byGroup[item.size_group]
      ? this.estimateBedrooms(item.avg_area, item.property_type) : byGroup[item.size_group];
  },

  /**
   * Name shown for a property type. Condominium and Apartment read as one kind: URA's split is a planning
   * one (Normanton Park is an "Apartment"). Rows keep URA's own label in flat_type.
   */
  displayType(type, short = false) {
    if (['CONDOMINIUM', 'APARTMENT', 'CONDO / APARTMENT'].includes(type)) return short ? 'Condo/Apt' : 'Condo / Apartment';
    return type === 'EXECUTIVE CONDOMINIUM' ? (short ? 'EC' : 'Executive Condo (EC)') : type;
  },

  /** One card per private property type × size group (district, MRT, street and project pages) */
  _renderPrivateTypeCards(container, items) {
    container.innerHTML = items.map(item => {
      const isCondo = item.property_type === 'CONDO / APARTMENT'; // both labels together: never on a project page
      const psf = psm => `$${this.formatNumber(this.psmToPsf(psm))}`;
      return `
      <div class="bg-gray-100 dark:bg-dark-700 rounded-xl border border-purple-500/10 p-3 hover:border-purple-500/30 transition-colors cursor-default">
        <div class="text-xs text-purple-500 dark:text-purple-300 mb-1">${this.displayType(item.property_type)} <span class="text-purple-400/60 dark:text-purple-300/60">~${this.privateSizeLabel(item)}</span></div>
        <div class="text-base font-bold">$${this.formatNumber(item.avg_price)}</div>
        <div class="text-xs text-gray-400 mt-0.5">${psf(item.avg_psm)}/sqft • ${this.sqmToSqft(item.avg_area)} sqft</div>
        ${isCondo && item.new_avg_psm && item.resale_avg_psm ? `<div class="text-xs text-gray-400 mt-0.5">New ${psf(item.new_avg_psm)}/sqft<br>Resale ${psf(item.resale_avg_psm)}/sqft</div>` : ''}
        <div class="text-xs text-gray-600 dark:text-gray-500 mt-1">${item.count} sales</div>
      </div>`;
    }).join('');
  },

  /** Group of a transaction row: HDB by real flat type, anything else treated as private */
  roomGroupOfTx(tx) {
    return this.roomGroupOfHdb(tx.flat_type) || this.roomGroupOfPrivate(tx.floor_area_sqm, tx.flat_type);
  },

  /** BTO flat → the group(s) it shows under. Studios count as 2 RM; unsplit "4-Room / 5-Room" rows show under both. */
  roomGroupsOfBto(flat) {
    if (/^Studio/i.test(flat.bto_label)) return ['2 ROOM'];
    const g = this.roomGroupOfHdb(flat.resale_flat_type);
    if (g) return [g];
    // Older records without a resale type: go by the label ("3-Room / 4-Room (split unrecoverable)", "5-Room Loft")
    if (/^3Gen/i.test(flat.bto_label)) return ['5 ROOM'];
    const groups = [...flat.bto_label.matchAll(/(\d)-Room/gi)].map(m => this.roomGroupOfHdb(`${m[1]} ROOM`)).filter(Boolean);
    return groups.length ? [...new Set(groups)] : Object.keys(this.ROOM_GROUPS); // type unknown: never hide it
  },

  /** True when no room button is selected or `group` is one of the selected ones */
  roomFilterAllows(group) {
    return this.selectedFlatTypes.size === 0 || (group != null && this.selectedFlatTypes.has(group));
  },

  /** Changes whenever another page is shown, so a response that arrives late can tell it is stale */
  _viewId: 0,

  /**
   * What is being opened, null when idle: `search` has the options of a search (null for a link), `reopen`
   * starts it again (null once handed over), `interrupted` is what it interrupted, in the same form.
   */
  _loading: null,
  _shownRooms: null, // rooms the page on screen was drawn with; null before the first page
  _shownAddress: null, // the address of the page on screen
  _checkLink: null, // { address, nav }: a /check link and the search it opened (nav = its _loading)

  /**
   * The one way to open a page: only the newest may change it. `open` passes every request through
   * latest(), which stops it (throws SUPERSEDED) once something newer was opened, so it must not touch
   * the page or App state before its last request. It returns false (or throws) when there is nothing to
   * show; then the page it interrupted opens after all. When `open` ends by calling another method that
   * navigates, it does so through latest.handOver(), so that the two count as one.
   * Returns what `open` returns, null when superseded.
   */
  async _navigate(open, search = null, interrupted = this._loading) {
    // Skip what handed over, and an identical search: repeating it (also with other rooms) replaces it
    while (interrupted && (!interrupted.reopen || (search && JSON.stringify(interrupted.search) === JSON.stringify(search)))) {
      interrupted = interrupted.interrupted;
    }
    const mine = this._loading = { search, interrupted, reopen: () => this._navigate(open, search, interrupted) };
    const view = this._viewId;
    const latest = async request => {
      const [result] = await Promise.allSettled([request]);
      if (this._loading !== mine) throw SUPERSEDED;
      if (result.status === 'rejected') throw result.reason;
      return result.value;
    };
    latest.handOver = next => {
      mine.reopen = null;
      return next();
    };
    this._showSearching(!!search);
    let result = false;
    try {
      result = await open(latest);
      return result;
    } catch (err) {
      if (err === SUPERSEDED) return null;
      throw err;
    } finally {
      if (this._loading === mine) {
        this._loading = null;
        this._showSearching(false);
        if (result === false && interrupted) interrupted.reopen().catch(err => console.error('Reopen failed:', err));
        else if (result === false && window.location.pathname + window.location.search !== this._shownAddress) this._hidePage();
        else if (this._viewId === view) this._restoreControls();
      }
    }
  },

  /** A link failed to load (e.g. through Back): the page on screen isn't the one its address names */
  _hidePage() {
    this._viewId++;
    document.title = 'WorthIt — Singapore HDB Resale Prices & Property Transaction Checker';
    for (const id of ['results-section', 'compare-section', 'bto-index-section', 'section-jump-bar', 'new-search-fab']) {
      document.getElementById(id)?.classList.add('hidden');
    }
  },

  /** Nothing new was opened: the controls show what is on screen again, so a press can be retried */
  _restoreControls() {
    if (this._compare && !document.getElementById('compare-section')?.classList.contains('hidden')) this._showCompareState();
    if (!this._shownRooms || document.getElementById('results-section')?.classList.contains('hidden')) return;
    this.selectedFlatTypes = new Set(this._shownRooms);
    this._updateFlatTypeUI();
  },

  _showSearching(on) {
    document.getElementById('search-btn').disabled = on;
    document.getElementById('search-btn-text').classList[on ? 'add' : 'remove']('hidden');
    document.getElementById('search-btn-loading').classList[on ? 'remove' : 'add']('hidden');
  },

  _onResultsShown() {
    this._viewId++;
    this._shownRooms = [...this.selectedFlatTypes];
    document.getElementById('bto-index-section')?.classList.add('hidden');
    // Show section jump bar and floating FAB (mobile only — hidden via CSS on sm+)
    const jumpBar = document.getElementById('section-jump-bar');
    const fab = document.getElementById('new-search-fab');
    if (jumpBar) jumpBar.classList.remove('hidden');
    if (fab) fab.classList.remove('hidden');
    // Leaving a town comparison; renderResults() re-shows "+ Compare" for HDB town results
    document.getElementById('compare-section')?.classList.add('hidden');
    document.getElementById('compare-add-select')?.classList.add('hidden');
    // Belongs to the previous search; renderPrivateSummary() re-shows it
    document.getElementById('private-summary-section')?.classList.add('hidden');
    // Reset the valuation card — postal searches re-populate it after facts load
    this._val = null;
    const valSec = document.getElementById('valuation-section');
    if (valSec) valSec.classList.add('hidden');
    const valRes = document.getElementById('val-result');
    if (valRes) { valRes.classList.add('hidden'); valRes.innerHTML = ''; }
    const valInput = document.getElementById('val-price-input');
    if (valInput) valInput.value = '';
    // Restore default visibility — renderBtoResults() hides these (no comparable
    // transactions/trend chart for a BTO project); every other render path needs
    // them visible again in case the previous search was a BTO one.
    document.getElementById('charts-section')?.classList.remove('hidden');
    document.getElementById('transactions-section')?.classList.remove('hidden');
    document.getElementById('map-section')?.classList.remove('hidden');
    document.getElementById('percentiles-section')?.classList.remove('hidden');
    // Containers only some pages use — those refill them after this runs
    for (const id of ['bto-comparison-container', 'bto-resale-container', 'top-projects']) {
      const el = document.getElementById(id);
      if (el) el.innerHTML = '';
    }
    // The HDB labels; other pages show different figures in the same 4 cards and relabel them after this
    this._setStatLabels('Median Price', 'Median $/sqft', 'Price Range', 'Most Popular');
  },

  _setStatLabels(...labels) {
    ['stat-median-label', 'stat-psf-label', 'stat-range-label', 'stat-popular-label'].forEach((id, i) => {
      const el = document.getElementById(id);
      if (el) el.textContent = labels[i];
    });
  },

  share() {
    const url = window.location.href;
    // GA4 Event 8: share
    if (navigator.share) {
      this.track('share', { method: 'web_share_api', page_path: window.location.pathname });
      navigator.share({ url }).catch(() => {});
    } else {
      this.track('share', { method: 'clipboard', page_path: window.location.pathname });
      navigator.clipboard.writeText(url).then(() => this.showToast('Link copied!')).catch(() => this.showToast('Copy failed'));
    }
  },

  openFeedback() {
    const modal = document.getElementById('feedback-modal');
    if (!modal) return;
    modal.classList.remove('hidden');
    this.track('feedback_open', { page_path: window.location.pathname });
    setTimeout(() => document.getElementById('feedback-message')?.focus(), 50);
  },

  closeFeedback() {
    document.getElementById('feedback-modal')?.classList.add('hidden');
  },

  async submitFeedback() {
    const message = document.getElementById('feedback-message').value.trim();
    if (!message) { this.showToast('Please enter some feedback'); return; }
    const email = document.getElementById('feedback-email').value.trim();
    const website = document.getElementById('feedback-website').value; // honeypot
    const submitBtn = document.getElementById('feedback-submit');
    submitBtn.disabled = true;
    try {
      await API.sendFeedback({
        message,
        email,
        website,
        route: window.location.pathname + window.location.search,
      });
      this.track('feedback_submit', { page_path: window.location.pathname });
      this.closeFeedback();
      document.getElementById('feedback-form').reset();
      this.showToast('Thanks for the feedback 🙏');
    } catch (err) {
      this.showToast('Could not send — please try again');
    } finally {
      submitBtn.disabled = false;
    }
  },

  showToast(msg) {
    const toast = document.getElementById('toast');
    if (!toast) return;
    toast.textContent = msg;
    toast.classList.remove('hidden');
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => toast.classList.add('hidden'), 2500);
  },

  _pressRoomButton(value) {
    if (value === 'ALL') {
      this.selectedFlatTypes.clear();
    } else if (this.selectedFlatTypes.has(value)) {
      this.selectedFlatTypes.delete(value);
    } else {
      this.selectedFlatTypes.add(value);
    }
    // GA4 Event 5: select_flat_type
    this.track('select_flat_type', { flat_types: this._getFlatTypeParam() });
    this._updateFlatTypeUI();
    return this._applyRooms();
  },

  /** Apply the selected rooms to what is loading, else to the page on screen */
  _applyRooms() {
    if (this._loading?.search) return this.search(this._loading.search);
    if (this._loading) return; // a link is opening: it uses the rooms when it renders
    // Not a hidden page left over from before a compare / BTO index view
    if (document.getElementById('results-section')?.classList.contains('hidden')) return;
    const page = this.lastResolvedData;
    // A price already checked for this block is checked again, for the same flat, so /check/<postal>?price= keeps its result
    const checkPrice = (this.currentPostalCode && this._val?.lookup?.postal === this.currentPostalCode && this._val.checked) || null;
    if (this.currentTown) return this.search({ query: this.currentPostalCode || this.currentTown, checkPrice });
    if (page?.isMrt) return this.search({ query: page.projectName });
    if (page?.isAddress) return this.search({ query: page.postal });
    if (page?.isStreet) return this.search({ query: page.name, street: page.slug });
    this._shownRooms = [...this.selectedFlatTypes];
    if (page?.isBto && this._btoData) {
      this._renderBtoFiltered(this._btoData);
      this._loadBtoMap(this._btoData);
    } else if (this.allTransactions.length) this.applyTransactionFilters();
  },

  _resetTransactionFilters() {
    for (const id of ['tx-search', 'tx-filter-type', 'tx-filter-storey', 'tx-filter-lease']) {
      document.getElementById(id).value = '';
    }
    document.getElementById('tx-sort').value = 'date-desc';
  },

  clearTransactionFilters() {
    this._resetTransactionFilters();
    this.applyTransactionFilters();
  },

  /** What an empty list says. "Clear filters" can't undo the room buttons, so it isn't offered when only they are in the way. */
  _emptyListHtml() {
    const filtered = ['tx-search', 'tx-filter-type', 'tx-filter-storey', 'tx-filter-lease'].some(id => document.getElementById(id).value);
    if (this.selectedFlatTypes.size && !filtered) {
      return `No ${[...this.selectedFlatTypes].sort().map(g => this.roomLabel(g)).join(' + ')} sales in this list<br>Pick another room type, or All, at the top of the page`;
    }
    return 'No transactions match your filters<br><button onclick="App.clearTransactionFilters()" class="mt-2 px-3 py-1.5 rounded-lg text-xs font-medium bg-brand-500/10 text-brand-500 hover:bg-brand-500/20 transition-colors">Clear filters</button>';
  },

  initTheme() {
    const isDark = document.documentElement.classList.contains('dark');
    this.updateThemeIcons(isDark);
  },

  toggleTheme() {
    const html = document.documentElement;
    const isDark = html.classList.toggle('dark');
    localStorage.setItem('theme', isDark ? 'dark' : 'light');
    this.updateThemeIcons(isDark);
    // Re-render charts and map tiles
    Charts.rerender();
    TransactionMap.updateTheme();
  },

  updateThemeIcons(isDark) {
    const sun = document.getElementById('theme-icon-sun');
    const moon = document.getElementById('theme-icon-moon');
    if (isDark) {
      sun.classList.remove('hidden');
      moon.classList.add('hidden');
    } else {
      sun.classList.add('hidden');
      moon.classList.remove('hidden');
    }
  },

  /**
   * street: open this street (slug) whatever the input says; its name can also be a condo's.
   * checkPrice: run the price check for this asking price once the block has loaded.
   * query: search for this instead of the text in the search box.
   * Returns true when a page was shown, false when not, null when something newer was opened meanwhile.
   */
  async search({ street = null, checkPrice = null, query = null } = {}) {
    const input = (query ?? document.getElementById('search-input').value).trim();
    if (!input) { this.showAlert('Please enter a town name, postal code, or project name.'); return false; }
    return this._navigate(latest => this._search(latest, input, street, checkPrice), { street, checkPrice, query: input });
  },

  async _search(latest, input, street, checkPrice) {
    const isPostalCode = /^\d{6}$/.test(input);
    const mrtName = input.match(/^(.+?)\s+MRT(?:\s+STATION)?$/i)?.[1];
    const districtMatch = input.match(/^(?:D(?:ISTRICT)?\s*)(\d{1,2})$/i);

    // GA4 Event 1: search
    const _searchType = street ? 'street' : isPostalCode ? 'postal' : districtMatch ? 'district' : mrtName ? 'mrt' : 'town';
    this.track('search', { search_type: _searchType, query: input });

    try {
      if (street) {
        if (await this._showStreet(street, latest)) return true;
        this.track('search_failed', { query: input, failure_reason: 'no_street' });
        this.showAlert('Street not found.');
        return false;
      }

      // Check if input is a district code (e.g., "D01", "D22", "District 22")
      if (districtMatch) {
        const districtCode = districtMatch[1].padStart(2, '0');
        const data = await latest(API.getDistrictOverview(districtCode));
        if (data.found) {
          this.currentTown = null;
          this.pinnedBlock = null;
          this.currentPostalCode = null;
          this.lastResolvedData = {
            lat: null,
            lng: null,
            town: null,
            isDistrict: true,
            district: data.district,
          };
          this.renderDistrictResults(data);
          return true;
        }
        this.track('search_failed', { query: input, failure_reason: 'no_district_data' });
        this.showAlert(`No data found for District ${districtCode}.`);
        return false;
      }

      // "<station> MRT" — a bare name stays a town/project search
      if (mrtName) {
        await latest(MrtNearest.load());
        const station = MrtNearest.mrtStations().find(s => s.name.toUpperCase() === mrtName.toUpperCase());
        if (station) {
          await this._showMrtStation(station, latest);
          return true;
        }
      }

      // First, try to resolve as HDB town/postal code (prioritize town names over private projects)
      const resolved = await latest(API.resolve(input));
      if (resolved.resolved && resolved.type === 'bto') {
        const data = await latest(API.getBtoProjectOverview(resolved.project));
        if (data && !data.error) {
          this._showBtoProject(data);
          return true;
        }
        this.track('search_failed', { query: input, failure_reason: 'bto_overview_missing' });
        this.showAlert('Could not load this BTO project.');
        return false;
      } else if (resolved.type === 'address') {
        await this._showAddress(resolved, latest);
        return true;
      } else if (resolved.resolved) {
        // Successfully matched as HDB town — show HDB results
      } else if (!isPostalCode) {
        // Not a known HDB town and not a postal code — try matching private property projects
        const projectResults = await latest(API.searchPrivateProjects(input, 5));
        if (projectResults.projects && projectResults.projects.length > 0) {
          const exact = projectResults.projects.find(p =>
            p.project.toUpperCase() === input.toUpperCase()
          );
          // A full street name beats a project that only contains it
          if (!exact && await this._showStreetNamed(input, latest)) return true;
          const privateProject = exact || projectResults.projects[0];
          const data = await latest(API.getPrivateProjectOverview(privateProject.project));
          if (data.found) {
            this._showPrivateProject(data, '', null, null);
            return true;
          }
        } else if (await this._showStreetNamed(input, latest)) {
          return true;
        }

        this.track('search_failed', { query: input, failure_reason: 'no_hdb_no_private' });
        this.showAlert(resolved.message || 'Could not find a matching location.');
        return false;
      } else {
        this.track('search_failed', { query: input, failure_reason: resolved.unavailable ? 'postal_lookup_down' : 'postal_no_match' });
        this.showAlert(resolved.message || 'Could not find a matching location.');
        return false;
      }

      // Fetch area overview — pass lat/lng for postal codes (distance-based block filter)
      const road = (isPostalCode && resolved.road) ? resolved.road : null;
      const searchLat = isPostalCode ? resolved.lat : null;
      const searchLng = isPostalCode ? resolved.lng : null;
      const data = await latest(API.getAreaOverview(resolved.town, this._getFlatTypeParam(), road, searchLat, searchLng));

      this.currentTown = resolved.town;
      this.lastResolvedData = resolved;
      this.currentStreet = road;
      this.currentPostalCode = isPostalCode ? input : null;

      // Parse block number from address so postal-code searches pin that block to top
      if (isPostalCode && resolved.address) {
        const m = resolved.address.toUpperCase().match(/^(?:BLK\s+)?(\d+[A-Z]?)\b/);
        this.pinnedBlock = m ? m[1] : null;
      } else {
        this.pinnedBlock = null;
      }

      const addressInfo = resolved.address ? ` (${resolved.address})` : '';
      this.renderResults(data, addressInfo, checkPrice);
      return true;

    } catch (err) {
      if (err === SUPERSEDED) throw err;
      console.error('Search error:', err);
      this.track('search_failed', { query: input, failure_reason: 'error', error_message: err.message });
      this.showAlert(`Search failed: ${err.message}`);
      return false;
    }
  },

  /** Sales within 800m of a station: the town layout, or the district layout where no HDB sold in 12 months */
  async _showMrtStation(station, latest) {
    const { hdb, priv } = await latest(API.getStationOverview(station.lat, station.lng, this._getFlatTypeParam()));
    this.currentTown = null;
    this.currentStreet = null;
    this.currentPostalCode = null;
    this.pinnedBlock = null;
    this.lastResolvedData = {
      lat: station.lat, lng: station.lng, town: null, isMrt: true, name: station.name, projectName: `${station.name} MRT`,
    };
    this._renderArea(hdb, priv);
  },

  /** A postal code that isn't an HDB block: the condo's own page, else sales within 800m of the building */
  async _showAddress({ input, address, building, project, lat, lng }, latest) {
    if (project) {
      const data = await latest(API.getPrivateProjectOverview(project));
      if (data.found) {
        this._showPrivateProject(data, ` (${address}, S${input})`, lat, lng);
        return;
      }
    }
    const { hdb, priv } = await latest(API.getStationOverview(lat, lng, this._getFlatTypeParam()));
    this.currentTown = null;
    this.currentStreet = null;
    this.currentPostalCode = input;
    this.pinnedBlock = null;
    const name = building || address;
    this.lastResolvedData = {
      lat, lng, town: null, isAddress: true, name, postal: input,
      projectName: building ? `${building} (${address})` : address,
    };
    this._renderArea(hdb, priv);
  },

  /** Sales within 300m of a street's whole line. False when there is no such street. */
  async _showStreet(street, latest) {
    const overview = await latest(API.getStreetOverview(street, this._getFlatTypeParam()));
    if (!overview) return false;
    const { hdb, priv } = overview;
    const { name, slug, lines } = hdb.near_street;
    this.currentTown = null;
    this.currentStreet = null;
    this.currentPostalCode = null;
    this.pinnedBlock = null;
    this.lastResolvedData = { lat: null, lng: null, town: null, isStreet: true, name, slug, lines, projectName: name };
    document.getElementById('search-input').value = name;
    this._renderArea(hdb, priv);
    return true;
  },

  /** Opens the street whose full name was typed ("tampines st 34"); a partial name never picks one */
  async _showStreetNamed(input, latest) {
    const { streets } = await latest(API.searchStreets(input, 1).catch(() => ({}))); // never block the project search
    return !!streets?.[0]?.exact && this._showStreet(streets[0].slug, latest);
  },

  _renderArea(hdb, priv) {
    // most_popular_type ignores the room buttons, so a filter that matches nothing keeps the HDB layout
    if (!hdb.town_summary.most_popular_type && priv.found) {
      // A street also lists HDB blocks whose last sale is older than 12 months
      if (this.lastResolvedData.isStreet) {
        priv.recent_transactions = [...priv.recent_transactions, ...hdb.recent_transactions];
      }
      this.renderDistrictResults(priv);
      return;
    }
    hdb.private_trend_data = priv.trend_data || [];
    hdb.has_private_sales = !!priv.recent_transactions?.length;
    this.renderResults(hdb, '');
    if (priv.found) this.renderPrivateSummary(priv);
    else this._mergePrivateSales(priv); // street with only older private sales: list them, no 12-month panel
  },

  /** What an MRT, street or address page is centred on; null for every other search */
  _searchedArea() {
    const r = this.lastResolvedData;
    if (r?.isMrt) return { ...r, type: 'mrt', badge: 'MRT', within: 'Within 800m (straight line)' };
    if (r?.isAddress) return { ...r, type: 'postal', badge: `S${r.postal}`, within: 'Within 800m (straight line)' };
    if (r?.isStreet) return { ...r, type: 'street', badge: 'Street', within: 'Within 300m of the street (straight line)' };
    return null;
  },

  renderResults(data, addressInfo, checkPrice = null) {
    const area = this._searchedArea();
    // GA4 Event 2: view_results
    this.track('view_results', {
      result_type: area ? area.type : 'hdb',
      location: area ? area.name : data.town,
      transaction_count: data.town_summary?.total_transactions_12m || 0,
    });

    const section = document.getElementById('results-section');
    section.classList.remove('hidden');
    setTimeout(() => section.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    this._onResultsShown();

    // Town header
    const title = area ? area.projectName : data.town;
    document.getElementById('town-title').textContent = title + addressInfo;

    const ts = data.town_summary;

    // Show proximity badge if street-filtered
    const subtitleParts = [];
    const noSales = area && !data.street_filtered && !data.has_private_sales;
    if (noSales) {
      subtitleParts.push(`No HDB or private sales found ${area.within.toLowerCase()}`);
      document.getElementById('charts-section')?.classList.add('hidden');
      document.getElementById('percentiles-section')?.classList.add('hidden');
      document.getElementById('transactions-section')?.classList.add('hidden');
    } else if (area) {
      subtitleParts.push(`${area.within} • ${ts.total_transactions_12m.toLocaleString()} HDB transactions in last 12 months`);
    } else if (data.street_filtered && data.street_names.length > 0) {
      subtitleParts.push(`📍 Near ${data.street_names[0]} — ${ts.total_transactions_12m.toLocaleString()} nearby transactions`);
    } else {
      const flatLabel = this.selectedFlatTypes.size ? [...this.selectedFlatTypes].sort().map(g => this.roomLabel(g)).join(' + ') : 'All Types';
      subtitleParts.push(`${flatLabel} • ${ts.total_transactions_12m.toLocaleString()} transactions in last 12 months`);
    }
    subtitleParts.push(`Data as of ${this.formatMonth(data.data_as_of)}`);
    document.getElementById('town-subtitle').textContent = subtitleParts.join(' • ');

    // Trend badge
    const trend = data.price_trend;
    const trendBadge = document.getElementById('badge-trend');
    const trendIcon = trend.direction === 'rising' ? '📈' : trend.direction === 'falling' ? '📉' : '➡️';
    const trendClass = trend.direction === 'rising' ? 'text-green-400' : trend.direction === 'falling' ? 'text-red-400' : 'text-amber-400';
    trendBadge.className = `inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium bg-gray-100 dark:bg-dark-700 ${trendClass}`;
    trendBadge.innerHTML = `${trendIcon} ${trend.direction.charAt(0).toUpperCase() + trend.direction.slice(1)} ${trend['1y_change'] >= 0 ? '+' : ''}${trend['1y_change']}% YoY`;

    // Volume badge
    document.getElementById('badge-volume').innerHTML = `<span class="w-2 h-2 rounded-full bg-brand-400"></span> ${ts.total_transactions_12m.toLocaleString()} transactions/yr`;

    // Stats cards
    document.getElementById('stat-median').textContent = ts.median_price ? `$${this.formatNumber(ts.median_price)}` : '--';
    document.getElementById('stat-psf').textContent = ts.median_psm ? `$${this.formatNumber(this.psmToPsf(ts.median_psm))}/sqft` : '--';
    document.getElementById('stat-range').textContent = ts.min_price ? `$${this.formatNumber(ts.min_price / 1000)}k - $${this.formatNumber(ts.max_price / 1000)}k` : '--';
    document.getElementById('stat-popular').textContent = ts.most_popular_type || '--';

    // Price by flat type cards
    const container = document.getElementById('price-type-cards');
    container.innerHTML = '';
    data.prices_by_type.forEach(item => {
      const card = document.createElement('div');
      card.className = 'bg-gray-100 dark:bg-dark-700 rounded-xl border border-gray-200 dark:border-white/5 p-3 hover:border-brand-500/30 transition-colors cursor-default';
      card.innerHTML = `
        <div class="text-xs text-gray-500 dark:text-gray-400 mb-1">${item.flat_type}</div>
        <div class="text-base font-bold">$${this.formatNumber(item.median_price)}</div>
        <div class="text-xs text-gray-400 mt-0.5">$${this.formatNumber(this.psmToPsf(item.median_psm))}/sqft</div>
        <div class="text-xs text-gray-600 dark:text-gray-500 mt-1">${item.count} sales</div>
      `;
      container.appendChild(card);
    });

    // Percentiles
    const pp = data.price_percentiles;
    document.getElementById('p10').textContent = pp.p10 ? `$${this.formatNumber(pp.p10)}` : '--';
    document.getElementById('p25').textContent = pp.p25 ? `$${this.formatNumber(pp.p25)}` : '--';
    document.getElementById('p50').textContent = pp.p50 ? `$${this.formatNumber(pp.p50)}` : '--';
    document.getElementById('p75').textContent = pp.p75 ? `$${this.formatNumber(pp.p75)}` : '--';
    document.getElementById('p90').textContent = pp.p90 ? `$${this.formatNumber(pp.p90)}` : '--';

    // Trend values
    const fmtPct = (v) => {
      if (v === 0 || v === null || v === undefined) return '--';
      const cls = v > 0 ? 'text-green-400' : v < 0 ? 'text-red-400' : 'text-gray-400';
      return `<span class="${cls}">${v >= 0 ? '+' : ''}${v}%</span>`;
    };
    document.getElementById('trend-6m').innerHTML = fmtPct(trend['6m_change']);
    document.getElementById('trend-1y').innerHTML = fmtPct(trend['1y_change']);
    document.getElementById('trend-3y').innerHTML = fmtPct(trend['3y_change']);
    document.getElementById('trend-5y').innerHTML = fmtPct(trend['5y_change']);

    // Charts — HDB primary, private secondary (if available for related districts)
    Charts.renderTrendChart(data.trend_data || [], data.private_trend_data || null);
    if (data.distribution && data.distribution.bins.length > 0) {
      Charts.renderDistributionChart(data.distribution.bins, data.distribution.counts);
    }

    // Transactions table
    this.allTransactions = data.recent_transactions || [];
    this.populateTypeFilter(this.allTransactions);
    this._resetTransactionFilters(); // the previous search's filters must not hide these rows
    this.applyTransactionFilters();

    // Load map — keep the promise so private markers wait for the map to exist
    const mapLoad = TransactionMap.load(this.allTransactions, this.lastResolvedData);

    // Update URL and meta for HDB search
    this.updateSeoForSearch(area ? area.type : 'hdb', area || data, !!checkPrice);
    if (area) return; // _renderArea() adds the private sales

    // Postal searches know the exact block — offer the asking-price check
    if (this.currentPostalCode) this.loadValuationCard({ postal: this.currentPostalCode }, {}, 'postal_search', checkPrice);

    const resolved = this.lastResolvedData;
    if (resolved && resolved.lat && resolved.lng) {
      // Postal code search — bounded nearby query instead of district-wide summary.
      // Chained after the map load: addNearbyProjects() silently no-ops if the
      // map isn't initialized yet, so racing it loses markers.
      const view = this._viewId;
      mapLoad
        .then(() => API.getNearbyHDB(resolved.lat, resolved.lng))
        .then(hdbData => {
          if (this._viewId !== view) return; // user moved on while this loaded
          if (hdbData.nearby_projects && hdbData.nearby_projects.length > 0) {
            TransactionMap.addNearbyProjects(hdbData.nearby_projects, null);
          }
        })
        .catch(err => {
          console.warn('Failed to load nearby private projects:', err.message);
        });
    } else {
      // Town-name search — load district-wide private summary
      this.loadPrivateSummaryForTown(data.town);
    }

    this._showCompareButton(data.town);
  },

  // Town → district mapping (mirrors server-side TOWN_TO_DISTRICTS)
  TOWN_TO_DISTRICTS: {
    'ANG MO KIO': ['20'], 'BEDOK': ['16'], 'BISHAN': ['11', '20'],
    'BUKIT BATOK': ['23'], 'BUKIT MERAH': ['04'], 'BUKIT PANJANG': ['23'],
    'BUKIT TIMAH': ['10', '21'], 'CENTRAL AREA': ['01', '02', '06', '07'],
    'CHOA CHU KANG': ['23', '24'], 'CLEMENTI': ['05', '21'],
    'GEYLANG': ['14'], 'HOUGANG': ['19', '28'],
    'JURONG EAST': ['22'], 'JURONG WEST': ['22', '24'],
    'KALLANG/WHAMPOA': ['08', '12', '13'], 'MARINE PARADE': ['15'],
    'PASIR RIS': ['17', '18'], 'PUNGGOL': ['19', '28'],
    'QUEENSTOWN': ['03', '05'], 'SEMBAWANG': ['27'],
    'SENGKANG': ['19', '28'], 'SERANGOON': ['19'],
    'TAMPINES': ['18'], 'TOA PAYOH': ['11', '12'],
    'WOODLANDS': ['25', '26'], 'YISHUN': ['27'],
  },

  async loadPrivateSummaryForTown(town) {
    const districts = this.TOWN_TO_DISTRICTS[town];
    if (!districts || districts.length === 0) return;

    const view = this._viewId;
    try {
      const data = await API.getDistrictSummary(districts);
      if (this._viewId !== view) return; // user moved on, or searched this town again, while this loaded
      if (data.found) {
        this.renderPrivateSummary(data);
      }
    } catch (err) {
      console.warn('Failed to load private property summary:', err.message);
    }
  },

  renderPrivateSummary(data) {
    const section = document.getElementById('private-summary-section');
    if (!section) return;
    section.classList.remove('hidden');

    const s = data.summary;
    document.getElementById('private-summary-stats').innerHTML = `
      <div class="flex items-center gap-4 flex-wrap">
        <div>
          <div class="text-xs text-purple-500 dark:text-purple-300/60 uppercase tracking-wider">Avg Price</div>
          <div class="text-lg font-bold text-purple-700 dark:text-purple-200">$${this.formatNumber(s.avg_price)}</div>
        </div>
        <div>
          <div class="text-xs text-purple-500 dark:text-purple-300/60 uppercase tracking-wider">Avg $/sqft</div>
          <div class="text-lg font-bold text-purple-700 dark:text-purple-200">$${this.formatNumber(this.psmToPsf(s.avg_psm))}</div>
        </div>
        <div>
          <div class="text-xs text-purple-500 dark:text-purple-300/60 uppercase tracking-wider">Transactions (12m)</div>
          <div class="text-lg font-bold text-purple-700 dark:text-purple-200">${s.total_transactions.toLocaleString()}</div>
        </div>
        <div>
          <div class="text-xs text-purple-500 dark:text-purple-300/60 uppercase tracking-wider">Price Range</div>
          <div class="text-sm font-medium text-purple-700 dark:text-purple-200">$${this.formatNumber(s.min_price / 1000)}k – $${this.formatNumber(s.max_price / 1000)}k</div>
        </div>
      </div>
    `;

    // Top projects list
    document.getElementById('private-summary-projects').innerHTML = this._topProjectsHtml(data.top_projects);

    this._mergePrivateSales(data);
  },

  /** Buttons for the projects with the most sales in 12 months; each opens its project */
  _topProjectsHtml(projects) {
    if (!projects?.length) return '';
    return `
      <div class="text-xs text-gray-500 mb-2">Top Projects</div>
      <div class="flex flex-wrap gap-2">
        ${projects.slice(0, 8).map(p => `
          <button onclick="document.getElementById('search-input').value='${p.project.replace(/'/g, "\\'")}';App.search();"
            class="px-2.5 py-1 rounded-lg bg-purple-100 dark:bg-purple-500/10 border border-purple-200 dark:border-purple-500/20 text-purple-700 dark:text-purple-300 text-xs hover:bg-purple-200 dark:hover:bg-purple-500/20 hover:border-purple-300 dark:hover:border-purple-500/40 transition-colors cursor-pointer">
            ${p.project} <span class="text-purple-500 dark:text-purple-300/50">${p.tx_count}</span>
          </button>
        `).join('')}
      </div>
    `;
  },

  /** Adds an overview's private sales to the transaction list and map */
  _mergePrivateSales(data) {
    // Build project_coords lookup for attaching lat/lng to transactions
    const projectGeoMap = {};
    if (data.project_coords) {
      for (const pc of data.project_coords) {
        if (pc.latitude && pc.longitude) {
          projectGeoMap[this.coordKey(pc.project, pc.street_name)] = { lat: pc.latitude, lng: pc.longitude };
        }
      }
    }

    // Merge private transactions into the main transaction list
    if (data.recent_transactions && data.recent_transactions.length > 0) {
      const privateTxs = data.recent_transactions.map(tx => {
        const coords = projectGeoMap[this.coordKey(tx.project, tx.street_name)];
        return {
          month: tx.month,
          town: 'PRIVATE',
          flat_type: tx.property_type || tx.flat_type,
          ...this.privateAddress(tx.project, tx.street_name),
          storey_range: tx.storey_range || '--',
          floor_area_sqm: tx.floor_area_sqm,
          flat_model: tx.tenure || '--',
          remaining_lease_years: tx.remaining_lease_years,
          resale_price: tx.resale_price,
          price_per_sqm: tx.price_per_sqm,
          is_private: true,
          is_freehold: tx.tenure === 'FREEHOLD',
          ...(coords ? { lat: coords.lat, lng: coords.lng } : {}),
        };
      });
      // Prepend private transactions (sorted by date) to existing HDB transactions
      this.allTransactions = [...privateTxs, ...this.allTransactions];
      this.populateTypeFilter(this.allTransactions);
      this.applyTransactionFilters();

      // Re-load map with combined HDB + private transactions
      TransactionMap.load(this.allTransactions, this.lastResolvedData);
    }
  },

  renderDistrictResults(data) {
    const area = this._searchedArea();
    // GA4 Event 2: view_results
    this.track('view_results', {
      result_type: area ? area.type : 'district',
      location: area ? area.name : `D${data.district}`,
      transaction_count: data.summary?.total_transactions || 0,
    });

    const section = document.getElementById('results-section');
    section.classList.remove('hidden');
    setTimeout(() => section.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    this._onResultsShown();

    // District header with label
    document.getElementById('town-title').innerHTML =
      `<span class="inline-flex items-center gap-2">` +
      `<span class="px-2 py-0.5 rounded-md bg-purple-100 dark:bg-purple-500/20 text-purple-700 dark:text-purple-300 text-xs font-semibold uppercase tracking-wider">${area ? area.badge : 'District'}</span>` +
      `${area ? area.projectName : data.district_label}</span>`;

    const s = data.summary;
    const subtitleParts = [];
    if (area) subtitleParts.push(area.within, 'No HDB sales in last 12 months');
    if (data.related_hdb_towns && data.related_hdb_towns.length > 0) {
      subtitleParts.push(`HDB Towns: ${data.related_hdb_towns.join(', ')}`);
    }
    subtitleParts.push(`${s.total_transactions.toLocaleString()} private transactions in 12 months`);
    document.getElementById('town-subtitle').textContent = subtitleParts.join(' • ');

    // Trend badge
    const trend = data.price_trend;
    const trendBadge = document.getElementById('badge-trend');
    const trendIcon = trend.direction === 'rising' ? '📈' : trend.direction === 'falling' ? '📉' : '➡️';
    const trendClass = trend.direction === 'rising' ? 'text-green-400' : trend.direction === 'falling' ? 'text-red-400' : 'text-amber-400';
    trendBadge.className = `inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium bg-gray-100 dark:bg-dark-700 ${trendClass}`;
    trendBadge.innerHTML = `${trendIcon} ${trend.direction.charAt(0).toUpperCase() + trend.direction.slice(1)} ${trend['1y_change'] >= 0 ? '+' : ''}${trend['1y_change']}% YoY`;

    // Volume badge
    document.getElementById('badge-volume').innerHTML = `<span class="w-2 h-2 rounded-full bg-purple-400"></span> ${s.total_transactions.toLocaleString()} transactions/yr`;

    // Stats cards — private figures are averages, and the last card is a town
    this._setStatLabels('Average Price', 'Average $/sqft', 'Price Range', 'HDB Town');
    document.getElementById('stat-median').textContent = `$${this.formatNumber(s.avg_price)}`;
    document.getElementById('stat-psf').textContent = `$${this.formatNumber(this.psmToPsf(s.avg_psm))}/sqft`;
    document.getElementById('stat-range').textContent = s.min_price ? `$${this.formatNumber(s.min_price / 1000)}k - $${this.formatNumber(s.max_price / 1000)}k` : '--';
    document.getElementById('stat-popular').textContent = data.related_hdb_towns?.[0] || '--';

    // Price by property type cards
    const container = document.getElementById('price-type-cards');
    container.innerHTML = '';
    this._renderPrivateTypeCards(container, data.prices_by_type);
    document.getElementById('top-projects').innerHTML = this._topProjectsHtml(data.top_projects);

    // Percentiles
    const pp = data.price_percentiles;
    document.getElementById('p10').textContent = pp.p10 ? `$${this.formatNumber(pp.p10)}` : '--';
    document.getElementById('p25').textContent = pp.p25 ? `$${this.formatNumber(pp.p25)}` : '--';
    document.getElementById('p50').textContent = pp.p50 ? `$${this.formatNumber(pp.p50)}` : '--';
    document.getElementById('p75').textContent = pp.p75 ? `$${this.formatNumber(pp.p75)}` : '--';
    document.getElementById('p90').textContent = pp.p90 ? `$${this.formatNumber(pp.p90)}` : '--';

    // Trend values
    const fmtPct = (v) => {
      if (v === 0 || v === null || v === undefined) return '--';
      const cls = v > 0 ? 'text-green-400' : v < 0 ? 'text-red-400' : 'text-gray-400';
      return `<span class="${cls}">${v >= 0 ? '+' : ''}${v}%</span>`;
    };
    document.getElementById('trend-6m').innerHTML = fmtPct(trend['6m_change']);
    document.getElementById('trend-1y').innerHTML = fmtPct(trend['1y_change']);
    document.getElementById('trend-3y').innerHTML = fmtPct(trend['3y_change']);
    document.getElementById('trend-5y').innerHTML = fmtPct(trend['5y_change']);

    // Charts — private primary, HDB secondary (if related towns have data)
    Charts.renderTrendChart(data.hdb_trend_data || null, data.trend_data || []);
    if (data.distribution && data.distribution.bins.length > 0) {
      Charts.renderDistributionChart(data.distribution.bins, data.distribution.counts);
    }

    // Transactions table
    this.allTransactions = (data.recent_transactions || []).map(tx => {
      // Detect transaction type: HDB has flat_type, private has project
      const isHDB = tx.flat_type && !tx.project;

      return {
        ...tx,
        // Set flat_type for display (HDB uses actual flat_type, private uses property_type)
        flat_type: isHDB ? tx.flat_type : (tx.property_type || '--'),
        // Set block/street for display (private: project + its street)
        ...(isHDB ? { block: tx.block, street_name: tx.street_name } : this.privateAddress(tx.project, tx.street_name)),
        remaining_lease_years: tx.remaining_lease_years,
        is_freehold: tx.tenure === 'FREEHOLD',
        // Mark transaction type for filtering/styling
        transaction_type: isHDB ? 'HDB' : 'PRIVATE',
        is_private: !isHDB,
      };
    });
    this.populateTypeFilter(this.allTransactions);
    this._resetTransactionFilters(); // the previous search's filters must not hide these rows
    this.applyTransactionFilters();

    // Update URL and meta for district search
    this.updateSeoForSearch(area ? area.type : 'district', area || data);

    // Build project_coords lookup for map rendering
    const districtGeoMap = {};
    if (data.project_coords) {
      for (const pc of data.project_coords) {
        if (pc.latitude && pc.longitude) {
          districtGeoMap[this.coordKey(pc.project, pc.street_name)] = { lat: pc.latitude, lng: pc.longitude };
        }
      }
    }

    // Attach lat/lng to private transactions for map rendering
    this.allTransactions = this.allTransactions.map(tx => {
      if (tx.is_private) {
        const coords = districtGeoMap[this.coordKey(tx.project, tx.street_name)];
        if (coords) return { ...tx, lat: coords.lat, lng: coords.lng };
      }
      return tx;
    });

    // Load map with transactions (private ones now have coordinates)
    TransactionMap.load(this.allTransactions, this.lastResolvedData);
  },

  setupTransactionFilters() {
    // GA4 Event 6: filter_transactions — debounced tracking helper
    const _trackFilter = (filterType, filterValue) => {
      this.track('filter_transactions', { filter_type: filterType, filter_value: filterValue });
    };
    document.getElementById('tx-search').addEventListener('input', (e) => { _trackFilter('search', e.target.value.trim() || 'text'); this.applyTransactionFilters(); });
    document.getElementById('tx-filter-type').addEventListener('change', (e) => { _trackFilter('type', e.target.value || 'all'); this.applyTransactionFilters(); });
    document.getElementById('tx-filter-storey').addEventListener('change', (e) => { _trackFilter('storey', e.target.value || 'all'); this.applyTransactionFilters(); });
    document.getElementById('tx-filter-lease').addEventListener('change', (e) => { _trackFilter('lease', e.target.value || 'all'); this.applyTransactionFilters(); });
    document.getElementById('tx-sort').addEventListener('change', (e) => { _trackFilter('sort', e.target.value); this.applyTransactionFilters(); });
  },

  populateTypeFilter(transactions) {
    const select = document.getElementById('tx-filter-type');
    const currentVal = select.value;
    // Keep "All Types" option, remove others
    while (select.options.length > 1) select.remove(1);
    const types = [...new Set(transactions.map(tx => this.displayType(tx.flat_type)))].sort();
    types.forEach(type => {
      const opt = document.createElement('option');
      opt.value = type;
      opt.textContent = type;
      select.appendChild(opt);
    });
    select.value = currentVal;
  },

  applyTransactionFilters() {
    const searchTerm = (document.getElementById('tx-search').value || '').toUpperCase().trim();
    const typeFilter = document.getElementById('tx-filter-type').value;
    const storeyFilter = document.getElementById('tx-filter-storey').value;
    const leaseFilter = document.getElementById('tx-filter-lease').value;
    const sortBy = document.getElementById('tx-sort').value;

    let filtered = [...this.allTransactions];

    // Text search: match block, street_name, flat_model
    if (searchTerm) {
      filtered = filtered.filter(tx => {
        const haystack = `${tx.block} ${tx.street_name} ${tx.flat_model} ${tx.flat_type} ${this.displayType(tx.flat_type)} ${tx.storey_range}`.toUpperCase();
        return haystack.includes(searchTerm);
      });
    }

    // Type filter
    if (typeFilter) {
      filtered = filtered.filter(tx => this.displayType(tx.flat_type) === typeFilter);
    }

    // Room buttons — HDB rows already match (the API filtered them); private rows are grouped by floor area
    if (this.selectedFlatTypes.size) {
      filtered = filtered.filter(tx => this.roomFilterAllows(this.roomGroupOfTx(tx)));
    }

    // Storey filter
    if (storeyFilter) {
      filtered = filtered.filter(tx => {
        const sr = tx.storey_range || '';
        if (storeyFilter === 'low') return sr.match(/^(0[1-6])/);
        if (storeyFilter === 'mid') return sr.match(/^(0[7-9]|1[0-8])/);
        if (storeyFilter === 'high') return sr.match(/^(19|2[0-9]|3[0-9]|4[0-9]|5[0-9])/);
        return true;
      });
    }

    // Lease filter
    if (leaseFilter) {
      filtered = filtered.filter(tx => this.leaseBucket(tx) === leaseFilter);
    }

    filtered.sort((a, b) => {
      switch (sortBy) {
        case 'date-desc': return b.month.localeCompare(a.month) || b.resale_price - a.resale_price;
        case 'date-asc': return a.month.localeCompare(b.month) || a.resale_price - b.resale_price;
        case 'price-desc': return b.resale_price - a.resale_price;
        case 'price-asc': return a.resale_price - b.resale_price;
        case 'psf-desc': return (b.price_per_sqm || 0) - (a.price_per_sqm || 0);
        case 'psf-asc': return (a.price_per_sqm || 0) - (b.price_per_sqm || 0);
        case 'area-desc': return (b.floor_area_sqm || 0) - (a.floor_area_sqm || 0);
        case 'area-asc': return (a.floor_area_sqm || 0) - (b.floor_area_sqm || 0);
        case 'lease-desc': return this.compareLease(a, b, -1);
        case 'lease-asc': return this.compareLease(a, b, 1);
        default: return 0;
      }
    });

    // Pin searched block to top for postal code searches
    if (this.pinnedBlock) {
      const pinned = filtered.filter(tx => (tx.block || '').toUpperCase() === this.pinnedBlock);
      const rest = filtered.filter(tx => (tx.block || '').toUpperCase() !== this.pinnedBlock);
      filtered = [...pinned, ...rest];
    }

    // Update count
    const countEl = document.getElementById('tx-count');
    if (countEl) {
      countEl.textContent = `(${filtered.length} of ${this.allTransactions.length})`;
    }

    this.renderTransactionsTable(filtered);
    return filtered.length;
  },

  renderTransactionsTable(transactions) {
    // Desktop table
    const tbody = document.getElementById('transactions-table');
    tbody.innerHTML = '';

    // Mobile cards
    const cardsContainer = document.getElementById('transactions-cards');
    cardsContainer.innerHTML = '';

    if (!transactions || transactions.length === 0) {
      tbody.innerHTML = `<tr><td colspan="8" class="py-8 text-center text-gray-500 text-sm">${this._emptyListHtml()}</td></tr>`;
      cardsContainer.innerHTML = `<div class="text-center text-gray-500 py-8 text-sm">${this._emptyListHtml()}</div>`;
      return;
    }

    // Compute median $/sqft per flat type for deal score coloring
    const _psfGroups = {};
    for (const tx of this.allTransactions) {
      const t = tx.flat_type || 'UNKNOWN';
      if (!_psfGroups[t]) _psfGroups[t] = [];
      if (tx.price_per_sqm) _psfGroups[t].push(tx.price_per_sqm);
    }
    const _typeMedian = {};
    for (const [t, vals] of Object.entries(_psfGroups)) {
      const s = [...vals].sort((a, b) => a - b);
      _typeMedian[t] = s[Math.floor(s.length / 2)];
    }
    const _dealDot = (psf, type) => {
      const med = _typeMedian[type] || 0;
      if (!med) return '';
      const ratio = psf / med;
      let color;
      if (ratio <= 1.0) {
        const t = Math.max(0, Math.min(1, (ratio - 0.70) / 0.30));
        const r = Math.round(34 + (96 - 34) * t), g = Math.round(197 + (165 - 197) * t), b = Math.round(94 + (250 - 94) * t);
        color = `rgb(${r},${g},${b})`;
      } else {
        const t = Math.max(0, Math.min(1, (ratio - 1.0) / 0.30));
        const r = Math.round(96 + (239 - 96) * t), g = Math.round(165 + (68 - 165) * t), b = Math.round(250 + (68 - 250) * t);
        color = `rgb(${r},${g},${b})`;
      }
      return `<span class="inline-block w-2 h-2 rounded-full shrink-0 mt-0.5" style="background:${color}" title="Deal score vs similar ${type} flats"></span>`;
    };

    // On a project's own page every row is private, and the badge would push out the bedroom estimate
    const showBadge = tx => tx.is_private && !this.lastResolvedData?.isPrivate;

    const mobileCards = [];
    // Nearest-MRT line on mobile cards (hidden until stations load / when coords are unknown)
    const _hasCoords = tx => tx.lat != null && tx.lng != null;
    const _fillMrt = (card, tx) => {
      const el = card.querySelector('.tx-mrt');
      const text = _hasCoords(tx) ? MrtNearest.label(tx.lat, tx.lng) : '';
      if (!el || !text) return;
      el.textContent = text;
      el.hidden = false;
    };

    transactions.forEach(tx => {
      const address = `${tx.block} ${tx.street_name || ''} Singapore`.trim();
      const mapsUrl = `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(address)}`;
      const leaseDisplay = tx.is_freehold ? '∞' : (tx.remaining_lease_years ? `${Math.round(tx.remaining_lease_years)}y` : '--');
      const addrKey = TransactionMap.addressKey(tx);

      // Desktop row
      const tr = document.createElement('tr');
      tr.className = 'border-b border-gray-200 dark:border-white/5 hover:bg-gray-50 dark:hover:bg-white/[0.02] transition-colors';
      tr.addEventListener('mouseenter', () => TransactionMap.highlightAddress(addrKey));
      tr.addEventListener('mouseleave', () => TransactionMap.unhighlight());
      tr.innerHTML = `
        <td class="py-2.5 pr-2 text-gray-400 text-xs">${this.formatMonth(tx.month)}</td>
        <td class="py-2.5 pr-2">
          <a href="${mapsUrl}" target="_blank" rel="noopener noreferrer"
             class="block text-brand-400 hover:text-brand-300 text-xs underline decoration-brand-400/30 hover:decoration-brand-300 transition-colors"
             title="${tx.block} ${tx.street_name || ''} — View on Google Maps">
            ${tx.block} ${tx.street_name || ''}
            <svg class="w-3 h-3 inline -mt-0.5 ml-0.5 shrink-0" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/></svg>
          </a>
        </td>
        <td class="py-2.5 pr-2 text-xs">
          ${showBadge(tx) ? '<span class="px-1 py-0.5 rounded bg-purple-100 dark:bg-purple-500/20 text-purple-700 dark:text-purple-300 text-xs mr-1">🏢</span>' : ''}
          <span class="px-1.5 py-0.5 rounded ${tx.is_private ? 'bg-purple-100 dark:bg-purple-500/10 text-purple-700 dark:text-purple-200' : 'bg-gray-200 dark:bg-dark-600/50 text-gray-600 dark:text-gray-300'}" title="${this.displayType(tx.flat_type)}">${this.displayType(tx.flat_type, true)}</span>
          ${tx.is_freehold !== undefined ? `<span class="ml-1 text-purple-600 dark:text-purple-300 text-xs">~${this.estimateBedrooms(tx.floor_area_sqm, tx.flat_type)}</span>` : ''}
        </td>
        <td class="py-2.5 pr-2 text-right text-gray-400 text-xs">${tx.storey_range || '--'}</td>
        <td class="py-2.5 pr-2 text-right text-xs">${this.sqmToSqft(tx.floor_area_sqm)} sqft</td>
        <td class="py-2.5 pr-2 text-right text-gray-400 text-xs">${leaseDisplay}</td>
        <td class="py-2.5 pr-2 text-right font-semibold text-xs">${(!tx.is_private && tx.block && tx.street_name)
          ? `<button type="button" class="val-row-btn font-semibold underline decoration-dotted underline-offset-2 decoration-emerald-500 hover:text-emerald-600 dark:hover:text-emerald-300 transition-colors" title="Check an asking price for a flat like this" aria-label="$${this.formatNumber(tx.resale_price)} — check an asking price for a flat like this">$${this.formatNumber(tx.resale_price)}</button>`
          : `$${this.formatNumber(tx.resale_price)}`}</td>
        <td class="py-2.5 pr-2 text-right text-gray-400 text-xs">$${this.formatNumber(this.psmToPsf(tx.price_per_sqm))}</td>
      `;
      tr.querySelector('.val-row-btn')?.addEventListener('click', () => this.checkLikeThis(tx));
      tbody.appendChild(tr);

      // Mobile card — collect into array for pagination
      const card = document.createElement('div');
      card.className = 'tx-card';
      card.addEventListener('mouseenter', () => TransactionMap.highlightAddress(addrKey));
      card.addEventListener('mouseleave', () => TransactionMap.unhighlight());
      card.addEventListener('click', (e) => { if (!e.target.closest('a')) TransactionMap.highlightAddress(addrKey); });
      card.innerHTML = `
        <div class="flex items-start justify-between gap-2">
          <a href="${mapsUrl}" target="_blank" rel="noopener noreferrer"
             class="text-brand-400 hover:text-brand-300 text-sm font-medium underline decoration-brand-400/30 hover:decoration-brand-300 transition-colors leading-tight">
            ${tx.block} ${tx.street_name || ''}
            <svg class="w-3 h-3 inline -mt-0.5 ml-0.5" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M10 6H6a2 2 0 00-2 2v10a2 2 0 002 2h10a2 2 0 002-2v-4M14 4h6m0 0v6m0-6L10 14"/></svg>
          </a>
          <span class="text-xs text-gray-500 whitespace-nowrap">${this.formatMonth(tx.month)}</span>
        </div>
        <div class="flex items-center justify-between mt-2 gap-2">
          <span class="text-lg font-bold">$${this.formatNumber(tx.resale_price)}</span>
          <span class="flex items-center gap-1.5 text-xs text-gray-400">${_dealDot(tx.price_per_sqm, tx.flat_type || 'UNKNOWN')}$${this.formatNumber(this.psmToPsf(tx.price_per_sqm))}/sqft</span>
        </div>
        <div class="flex items-center gap-2 mt-2 text-xs text-gray-400 flex-wrap">
          ${showBadge(tx) ? '<span class="px-1 py-0.5 rounded bg-purple-100 dark:bg-purple-500/20 text-purple-700 dark:text-purple-300 text-xs">🏢 Private</span>' : ''}
          <span class="px-1.5 py-0.5 rounded ${tx.is_private ? 'bg-purple-100 dark:bg-purple-500/10 text-purple-700 dark:text-purple-200' : 'bg-gray-200 dark:bg-dark-600/50 text-gray-600 dark:text-gray-300'}">${this.displayType(tx.flat_type)}</span>
          ${tx.is_freehold !== undefined ? `<span class="text-purple-600 dark:text-purple-300">~${this.estimateBedrooms(tx.floor_area_sqm, tx.flat_type)}</span>` : ''}
          <span>·</span>
          <span>${this.sqmToSqft(tx.floor_area_sqm)}sqft</span>
          <span>·</span>
          <span>Floor ${tx.storey_range || '--'}</span>
          <span>·</span>
          <span>Lease ${leaseDisplay}</span>
          ${(!tx.is_private && tx.block && tx.street_name) ? '<button class="val-row-btn ml-auto px-2 py-1 rounded-lg text-[11px] font-medium bg-emerald-500/10 text-emerald-600 dark:text-emerald-300 active:bg-emerald-500/20 whitespace-nowrap">💰 Check a price</button>' : ''}
        </div>
        <div class="tx-mrt mt-1.5 text-xs text-gray-500 dark:text-gray-400" hidden></div>
      `;
      _fillMrt(card, tx);
      card._tx = tx;
      card.querySelector('.val-row-btn')?.addEventListener('click', (e) => { e.stopPropagation(); this.checkLikeThis(tx); });
      mobileCards.push(card);
    });

    // Stations not fetched yet — fill the MRT lines once they arrive (one shared fetch)
    if (!MrtNearest.stations && transactions.some(_hasCoords)) {
      MrtNearest.load().then(s => { if (s) mobileCards.forEach(card => _fillMrt(card, card._tx)); });
    }

    // Paginate mobile cards: show first 25, then "Show more" button
    const MOBILE_PAGE = 25;
    mobileCards.slice(0, MOBILE_PAGE).forEach(card => cardsContainer.appendChild(card));
    if (mobileCards.length > MOBILE_PAGE) {
      const btn = document.createElement('button');
      btn.className = 'w-full py-3 mt-1 text-sm font-medium text-brand-500 bg-gray-50 dark:bg-dark-700/50 border border-gray-200 dark:border-white/10 rounded-xl hover:bg-gray-100 dark:hover:bg-dark-600 transition-colors';
      btn.textContent = `Show ${mobileCards.length - MOBILE_PAGE} more transactions`;
      btn.onclick = () => {
        btn.remove();
        mobileCards.slice(MOBILE_PAGE).forEach(card => cardsContainer.appendChild(card));
      };
      cardsContainer.appendChild(btn);
    }
  },

  // ============================================================
  // VALUATION — "Check My Price" card
  // ============================================================

  /** Accepts "685k", "$685,000", "0.685m" → integer dollars (null if unparseable) */
  parsePrice(str) {
    if (!str) return null;
    let s = String(str).trim().toLowerCase().replace(/[$,\s]/g, '');
    let mult = 1;
    if (s.endsWith('k')) { mult = 1e3; s = s.slice(0, -1); }
    else if (s.endsWith('m')) { mult = 1e6; s = s.slice(0, -1); }
    const n = parseFloat(s);
    if (!isFinite(n) || n <= 0) return null;
    return Math.round(n * mult);
  },

  /** Same anchor colors as the map's getValueStyle(): 0=red, 50=blue (fair), 100=green */
  _valScoreColor(score) {
    const lerp = (a, b, t) => Math.round(a + (b - a) * t);
    if (score >= 50) {
      const t = (score - 50) / 50;
      return `rgb(${lerp(96, 34, t)},${lerp(165, 197, t)},${lerp(250, 94, t)})`;
    }
    const t = score / 50;
    return `rgb(${lerp(239, 96, t)},${lerp(68, 165, t)},${lerp(68, 250, t)})`;
  },

  _defaultAreaFor(type) {
    const tf = this._val?.facts.flat_types.find(t => t.flat_type === type);
    if (!tf || tf.areas.length === 0) return null;
    // Server's subject default is the block's most common size for its default type
    if (type === this._val.subject.flat_type && this._val.subject.floor_area_sqm) {
      return this._val.subject.floor_area_sqm;
    }
    return tf.areas[Math.floor(tf.areas.length / 2)];
  },

  /**
   * Fetch block facts and show the card.
   * lookup: { postal } or { block, street }; presel: { flat_type, area, storey } from a transaction row.
   * checkPrice: asking price to check straight away, or { price, flat_type, area, storey } to check it for that flat.
   * Returns false when another page or block was opened meanwhile.
   */
  async loadValuationCard(lookup, presel = {}, source = 'postal_search', checkPrice = null) {
    if (checkPrice?.price) ({ price: checkPrice, ...presel } = checkPrice);
    const sec = document.getElementById('valuation-section');
    const view = this._viewId;
    const load = this._valLoad = {};
    const stale = () => this._viewId !== view || this._valLoad !== load;
    try {
      const data = await API.getValuation(lookup);
      if (stale()) return false;
      if (!data.found || !data.block_facts?.flat_types?.length) { sec.classList.add('hidden'); return; }

      const facts = data.block_facts;
      const selType = (presel.flat_type && facts.flat_types.some(t => t.flat_type === presel.flat_type))
        ? presel.flat_type : data.subject.flat_type;
      this._val = { lookup, facts, subject: data.subject, selType, selArea: null, selStorey: null };
      const tf = facts.flat_types.find(t => t.flat_type === selType);
      this._val.selArea = (presel.area && tf?.areas.includes(presel.area)) ? presel.area : this._defaultAreaFor(selType);
      this._val.selStorey = (presel.storey && tf?.storey_ranges.includes(presel.storey)) ? presel.storey : null;

      const s = data.subject;
      const lease = facts.remaining_lease_years;
      document.getElementById('val-subtitle').textContent =
        `Blk ${s.block} ${s.street_name}${lease != null ? ` · ~${Math.round(lease)}y lease remaining` : ''} — seen an asking price? Check if it's fair.`;

      this._renderValChips();
      const valRes = document.getElementById('val-result');
      valRes.classList.add('hidden');
      valRes.innerHTML = '';
      sec.classList.remove('hidden');
      this.track('valuation_open', { source });

      // /check/<postal>?price=... deep link — auto-run once facts are in
      if (checkPrice) {
        document.getElementById('val-price-input').value = String(checkPrice);
        setTimeout(() => sec.scrollIntoView({ behavior: 'smooth', block: 'center' }), 150);
        this.submitValuation();
      }
    } catch (err) {
      console.error('Valuation card error:', err);
      if (stale()) return false;
      sec.classList.add('hidden');
    }
  },

  _valChip(label, active, onClick) {
    const b = document.createElement('button');
    b.className = `px-2.5 py-1 rounded-lg border text-xs transition-colors ${active
      ? 'bg-emerald-600 border-emerald-600 text-white font-semibold'
      : 'bg-gray-100 dark:bg-dark-700 border-gray-200 dark:border-white/10 text-gray-600 dark:text-gray-300 hover:border-emerald-500/50'}`;
    b.textContent = label;
    b.addEventListener('click', onClick);
    return b;
  },

  _renderValChips() {
    if (!this._val) return;
    const { facts, selType, selArea, selStorey } = this._val;
    const tf = facts.flat_types.find(t => t.flat_type === selType);
    const clearResult = () => {
      const valRes = document.getElementById('val-result');
      valRes.classList.add('hidden');
      valRes.innerHTML = '';
    };
    const showRow = (id, show) => {
      const row = document.getElementById(id);
      row.classList.toggle('hidden', !show);
      row.classList.toggle('flex', show);
    };

    // Flat type — only when the block has transacted more than one type
    const typeChips = document.getElementById('val-type-chips');
    typeChips.innerHTML = '';
    for (const t of facts.flat_types) {
      typeChips.appendChild(this._valChip(t.flat_type, t.flat_type === selType, () => {
        this._val.selType = t.flat_type;
        this._val.selArea = this._defaultAreaFor(t.flat_type);
        this._val.selStorey = null;
        clearResult();
        this._renderValChips();
      }));
    }
    showRow('val-type-row', facts.flat_types.length > 1);

    // Floor area — standard sizes seen in this block for the chosen type
    const areaChips = document.getElementById('val-area-chips');
    areaChips.innerHTML = '';
    for (const a of (tf?.areas || [])) {
      areaChips.appendChild(this._valChip(`${this.sqmToSqft(a)} sqft`, a === selArea, () => {
        this._val.selArea = a;
        clearResult();
        this._renderValChips();
      }));
    }
    showRow('val-area-row', (tf?.areas.length || 0) > 1);

    // Storey — optional; "Any" skips the storey adjustment
    const storeyChips = document.getElementById('val-storey-chips');
    storeyChips.innerHTML = '';
    const ranges = tf?.storey_ranges || [];
    if (ranges.length > 0) {
      storeyChips.appendChild(this._valChip('Any', selStorey === null, () => {
        this._val.selStorey = null;
        clearResult();
        this._renderValChips();
      }));
      for (const r of ranges) {
        storeyChips.appendChild(this._valChip(r, r === selStorey, () => {
          this._val.selStorey = r;
          clearResult();
          this._renderValChips();
        }));
      }
    }
    showRow('val-storey-row', ranges.length > 0);
  },

  async submitValuation() {
    if (!this._val) return;
    const val = this._val;
    const view = this._viewId;
    const price = this.parsePrice(document.getElementById('val-price-input').value);
    if (!price || price < 50000 || price > 5000000) {
      this.showToast('Enter a price between $50k and $5m');
      document.getElementById('val-price-input').focus();
      return;
    }
    // Set now, so a room button pressed while it loads checks it again
    const checked = val.checked = { price, flat_type: val.selType, area: val.selArea, storey: val.selStorey };
    // The address already names this check (a /check link): title it now, whatever the answer
    if (window.location.pathname + window.location.search === `/check/${val.lookup.postal}?price=${price}`) this._checkTitle(price);
    // Another page, block or a newer check since: this answer is out of date
    const stale = () => this._viewId !== view || this._val !== val || val.checked !== checked;
    const btn = document.getElementById('val-check-btn');
    btn.disabled = true;
    this.track('valuation_check', { price });
    try {
      const params = { ...this._val.lookup, price, flat_type: this._val.selType };
      if (this._val.selArea) params.area_sqm = this._val.selArea;
      if (this._val.selStorey) params.storey_range = this._val.selStorey;
      const data = await API.getValuation(params);
      if (stale()) return;
      if (!data.found || !data.valuation) {
        this._valMessage(data.valuation_message || data.message || 'Could not estimate a fair value for this flat.');
        return;
      }
      this.renderValuationResult(data.valuation);
      this.track('valuation_result', { deal_score: data.valuation.deal_score, confidence: data.valuation.confidence });
      this._pushCheckUrl(price);
    } catch (err) {
      console.error('Valuation error:', err);
      // In place of the previous result, which is for another price
      if (!stale()) this._valMessage('Check failed — please try again.');
    } finally {
      if (val.checked === checked) btn.disabled = false;
    }
  },

  _valMessage(text) {
    const valRes = document.getElementById('val-result');
    valRes.innerHTML = `<p class="text-sm text-gray-500 dark:text-gray-400">${text}</p>`;
    valRes.classList.remove('hidden');
  },

  renderValuationResult(v) {
    const fmt = n => this.formatNumber(n);
    const color = this._valScoreColor(v.deal_score);
    const diffPct = Math.round((v.asking_price - v.fair_value) / v.fair_value * 100);
    const diffLabel = diffPct === 0 ? 'right at the typical price'
      : `${Math.abs(diffPct)}% ${diffPct > 0 ? 'above' : 'below'} typical`;
    const basis = v.radius_m
      ? `${v.comps_used} sales of ${this._val.selType} flats within ${v.radius_m}m in the last 12 months${v.lease_filtered ? ', similar lease' : ''}${v.storey_adjusted ? ', storey-adjusted' : ''}`
      : `${v.comps_used} ${this._val.selType} sales across ${this._val.subject.town} in the last 12 months`;
    const confStyles = {
      high: 'bg-emerald-100 dark:bg-emerald-500/20 text-emerald-700 dark:text-emerald-300',
      medium: 'bg-amber-100 dark:bg-amber-500/20 text-amber-700 dark:text-amber-300',
      low: 'bg-red-100 dark:bg-red-500/20 text-red-700 dark:text-red-300',
    };
    const compRows = v.comps.map(c => `
      <div class="flex items-center justify-between gap-2 py-1 border-b border-gray-100 dark:border-white/5 last:border-0">
        <span class="truncate">${this.formatMonth(c.month)} · Blk ${c.block} ${c.street_name} · ${c.storey_range || '--'}</span>
        <span class="whitespace-nowrap">$${fmt(c.resale_price)} <span class="text-gray-400">· $${fmt(this.psmToPsf(c.price_per_sqm))}/sqft${c.dist_m != null ? ` · ${c.dist_m}m` : ''}</span></span>
      </div>`).join('');

    const valRes = document.getElementById('val-result');
    valRes.innerHTML = `
      <div class="flex items-center gap-4">
        <div class="w-16 h-16 sm:w-20 sm:h-20 rounded-full flex flex-col items-center justify-center text-white shrink-0" style="background:${color}">
          <span class="text-xl sm:text-2xl font-black leading-none">${v.deal_score}</span>
          <span class="text-[9px] uppercase tracking-wider opacity-80">score</span>
        </div>
        <div class="min-w-0">
          <div class="text-lg font-bold" style="color:${color}">${v.verdict}</div>
          <div class="text-sm text-gray-600 dark:text-gray-300">Fair range <b>$${fmt(v.fair_low)} – $${fmt(v.fair_high)}</b> · typical <b>$${fmt(v.fair_value)}</b></div>
          <div class="text-xs text-gray-400 mt-0.5">Asking $${fmt(v.asking_price)} is ${diffLabel} · higher than ${v.percentile_rank}% of comparable $/sqft</div>
        </div>
      </div>
      <p class="text-xs text-gray-400 mt-3">
        Based on ${basis}
        <span class="ml-1 px-1.5 py-0.5 rounded ${confStyles[v.confidence] || confStyles.low} text-[10px] font-semibold uppercase">${v.confidence} confidence</span>
      </p>
      <details class="mt-2">
        <summary class="text-xs text-brand-500 cursor-pointer select-none">Show ${v.comps.length} comparable sales</summary>
        <div class="mt-2 text-xs text-gray-500 dark:text-gray-400 max-h-48 overflow-y-auto pr-1">${compRows}</div>
      </details>
    `;
    valRes.classList.remove('hidden');
  },

  /** Shareable deep link — only for postal-based checks */
  _pushCheckUrl(price) {
    const postal = this._val?.lookup?.postal;
    if (!postal) return;
    const path = `/check/${postal}?price=${price}`;
    if (window.location.pathname + window.location.search !== path) {
      history.pushState({ type: 'check', path }, '', path);
      if (typeof gtag === 'function') gtag('event', 'page_view', { page_path: path });
    }
    this._shownAddress = path;
    this._checkTitle(price);
  },

  _checkTitle(price) {
    document.title = `Is $${this.formatNumber(price)} fair for Blk ${this._val.subject.block} ${this._val.subject.street_name}? | WorthIt`;
  },

  /** "Check a price like this" from a transaction row/card */
  async checkLikeThis(tx) {
    const loaded = await this.loadValuationCard(
      { block: tx.block, street: tx.street_name },
      { flat_type: tx.flat_type, area: tx.floor_area_sqm, storey: tx.storey_range || null },
      'transaction_row'
    );
    if (loaded === false) return;
    const sec = document.getElementById('valuation-section');
    if (!sec.classList.contains('hidden')) {
      document.getElementById('val-price-input').value = this.formatNumber(tx.resale_price);
      sec.scrollIntoView({ behavior: 'smooth', block: 'center' });
      setTimeout(() => document.getElementById('val-price-input')?.focus({ preventScroll: true }), 400);
    } else {
      this.showToast('No price-check data for this block');
    }
  },

  renderPrivateResults(data, addressInfo) {
    // GA4 Event 2: view_results
    this.track('view_results', {
      result_type: 'private',
      location: data.project?.project || '',
      transaction_count: data.project?.total_transactions || 0,
    });

    const section = document.getElementById('results-section');
    section.classList.remove('hidden');
    setTimeout(() => section.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    this._onResultsShown();

    const proj = data.project;
    const segmentLabels = { CCR: 'Core Central', RCR: 'Rest of Central', OCR: 'Outside Central' };
    const segmentColors = { CCR: 'text-amber-400', RCR: 'text-blue-400', OCR: 'text-green-400' };

    // Title with private badge
    document.getElementById('town-title').innerHTML =
      `<span class="inline-flex items-center gap-2">` +
      `<span class="px-2 py-0.5 rounded-md bg-purple-100 dark:bg-purple-500/20 text-purple-700 dark:text-purple-300 text-xs font-semibold uppercase tracking-wider">Private</span>` +
      `${proj.project}${addressInfo}</span>`;

    // Subtitle
    const subtitleParts = [];
    subtitleParts.push(`${proj.street_name}`);
    subtitleParts.push(`District ${proj.district}`);
    if (proj.market_segment) {
      subtitleParts.push(`${segmentLabels[proj.market_segment] || proj.market_segment} (${proj.market_segment})`);
    }
    // The page says "Condo / Apartment"; URA's own label goes here
    const uraType = { CONDOMINIUM: 'Condominium', APARTMENT: 'Apartment' };
    const uraRow = (data.recent_transactions || []).find(tx => uraType[tx.property_type]);
    if (uraRow) subtitleParts.push(`URA category: ${uraType[uraRow.property_type]}`);
    subtitleParts.push(`${proj.total_transactions.toLocaleString()} transactions`);
    subtitleParts.push(`Data as of ${this.formatMonth(proj.latest)}`);
    document.getElementById('town-subtitle').textContent = subtitleParts.join(' • ');

    // Trend badge
    const trend = data.price_trend;
    const trendBadge = document.getElementById('badge-trend');
    const trendIcon = trend.direction === 'rising' ? '📈' : trend.direction === 'falling' ? '📉' : '➡️';
    const trendClass = trend.direction === 'rising' ? 'text-green-400' : trend.direction === 'falling' ? 'text-red-400' : 'text-amber-400';
    trendBadge.className = `inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-sm font-medium bg-gray-100 dark:bg-dark-700 ${trendClass}`;
    trendBadge.innerHTML = `${trendIcon} ${trend.direction.charAt(0).toUpperCase() + trend.direction.slice(1)} ${trend['1y_change'] >= 0 ? '+' : ''}${trend['1y_change']}% YoY`;

    // Volume badge
    document.getElementById('badge-volume').innerHTML = `<span class="w-2 h-2 rounded-full bg-purple-400"></span> ${proj.total_transactions.toLocaleString()} total transactions`;

    // Stats cards — these differ from an HDB search, so relabel them
    this._setStatLabels('Average Price', 'Average $/sqft', 'Tenure', 'District');
    document.getElementById('stat-median').textContent = `$${this.formatNumber(proj.avg_price)}`;
    document.getElementById('stat-psf').textContent = `$${this.formatNumber(this.psmToPsf(proj.avg_psm))}/sqft`;
    document.getElementById('stat-range').textContent = proj.tenure || '--';
    document.getElementById('stat-popular').textContent = `D${proj.district} • ${segmentLabels[proj.market_segment] || proj.market_segment || ''}`;

    // Price by property type cards
    const container = document.getElementById('price-type-cards');
    container.innerHTML = '';
    this._renderPrivateTypeCards(container, data.prices_by_type);

    // Percentiles
    const pp = data.price_percentiles;
    document.getElementById('p10').textContent = pp.p10 ? `$${this.formatNumber(pp.p10)}` : '--';
    document.getElementById('p25').textContent = pp.p25 ? `$${this.formatNumber(pp.p25)}` : '--';
    document.getElementById('p50').textContent = pp.p50 ? `$${this.formatNumber(pp.p50)}` : '--';
    document.getElementById('p75').textContent = pp.p75 ? `$${this.formatNumber(pp.p75)}` : '--';
    document.getElementById('p90').textContent = pp.p90 ? `$${this.formatNumber(pp.p90)}` : '--';

    // Trend values
    const fmtPct = (v) => {
      if (v === 0 || v === null || v === undefined) return '--';
      const cls = v > 0 ? 'text-green-400' : v < 0 ? 'text-red-400' : 'text-gray-400';
      return `<span class="${cls}">${v >= 0 ? '+' : ''}${v}%</span>`;
    };
    document.getElementById('trend-6m').innerHTML = fmtPct(trend['6m_change']);
    document.getElementById('trend-1y').innerHTML = fmtPct(trend['1y_change']);
    document.getElementById('trend-3y').innerHTML = fmtPct(trend['3y_change']);
    document.getElementById('trend-5y').innerHTML = fmtPct(trend['5y_change']);

    // Charts — private project only, single line
    Charts.renderTrendChart(null, data.trend_data || []);
    if (data.distribution && data.distribution.bins.length > 0) {
      Charts.renderDistributionChart(data.distribution.bins, data.distribution.counts);
    }

    // Transactions table — private format
    this.allTransactions = (data.recent_transactions || []).map(tx => ({
      ...tx,
      flat_type: tx.property_type || tx.flat_type,
      ...this.privateAddress(proj.project, tx.street_name || proj.street_name),
      // Each sale has its street's position; without one, the project's (also for the nearest-MRT line on mobile cards)
      lat: tx.lat ?? this.lastResolvedData?.lat ?? null,
      lng: tx.lng ?? this.lastResolvedData?.lng ?? null,
      remaining_lease_years: tx.remaining_lease_years,
      is_freehold: tx.tenure === 'FREEHOLD',
      is_private: true,
    }));
    this.populateTypeFilter(this.allTransactions);
    this._resetTransactionFilters(); // the previous search's filters must not hide these rows
    this.applyTransactionFilters();

    // Update URL and meta for private search
    this.updateSeoForSearch('private', data);

    // Show transactions on map: private project + nearby HDB
    const coords = this.lastResolvedData;
    if (coords && coords.lat && coords.lng) {
      // Start with private project transactions
      // (with the positions the server gave, not the ones filled in above)
      const sales = this.allTransactions.map((tx, i) => ({ ...tx, lat: data.recent_transactions[i].lat, lng: data.recent_transactions[i].lng }));
      TransactionMap.loadPreGeocoded(sales, coords.lat, coords.lng, coords, data.street_positions);

      // Also fetch nearby HDB transactions + private projects and add them to the map
      const view = this._viewId;
      API.getNearbyHDB(coords.lat, coords.lng).then(hdbData => {
        if (this._viewId !== view) return; // user moved on while this loaded
        if (hdbData.transactions && hdbData.transactions.length > 0) {
          TransactionMap.addNearbyHDB(hdbData.transactions);
        }
        if (hdbData.nearby_projects && hdbData.nearby_projects.length > 0) {
          TransactionMap.addNearbyProjects(hdbData.nearby_projects, coords.projectName);
        }
      }).catch(err => {
        console.warn('Failed to load nearby transactions:', err.message);
      });
    } else {
      // No project coords — plot whatever transactions carry lat/lng (usually none)
      TransactionMap.load(this.allTransactions, this.lastResolvedData);
    }
  },

  renderBtoResults(data) {
    this.track('view_results', { result_type: 'bto', location: data.project, town: data.town });

    const section = document.getElementById('results-section');
    section.classList.remove('hidden');
    setTimeout(() => section.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    this._onResultsShown();
    // BTO has no comparable transactions table, trend chart, or resale percentiles
    document.getElementById('charts-section')?.classList.add('hidden');
    document.getElementById('transactions-section')?.classList.add('hidden');
    document.getElementById('percentiles-section')?.classList.add('hidden');

    const townLabel = data.town.replace(/\w\S*/g, w => w.charAt(0) + w.slice(1).toLowerCase());
    const classColors = {
      Standard: 'bg-gray-100 dark:bg-dark-700 text-gray-700 dark:text-gray-300',
      Plus: 'bg-blue-100 dark:bg-blue-500/20 text-blue-700 dark:text-blue-300',
      Prime: 'bg-purple-100 dark:bg-purple-500/20 text-purple-700 dark:text-purple-300',
    };

    // Header
    document.getElementById('town-title').innerHTML =
      `<span class="inline-flex items-center gap-2 flex-wrap">` +
      `<span class="px-2 py-0.5 rounded-md bg-orange-100 dark:bg-orange-500/20 text-orange-700 dark:text-orange-300 text-xs font-semibold uppercase tracking-wider">BTO</span>` +
      (data.classification ? `<span class="px-2 py-0.5 rounded-md text-xs font-semibold ${classColors[data.classification] || classColors.Standard}">${data.classification}</span>` : '') +
      `${data.display_name}</span>`;

    const statusText = data.status === 'upcoming' ? 'Applications not open yet'
      : data.status === 'open' ? `Applications open ${data.application_start} – ${data.application_end}`
      : `Applications closed ${data.application_end || ''}`;
    document.getElementById('town-subtitle').textContent = data.location_desc
      ? `${townLabel} • ${data.launch_label} • ${statusText} • ${data.location_desc}`
      : `${townLabel} • ${data.launch_label} • ${statusText}`;

    this._btoData = data;
    this._renderBtoFiltered(data);
    this.updateSeoForSearch('bto', data);
    this._loadBtoMap(data);
  },

  /** Everything on a BTO page that follows the room buttons; re-run on every button click */
  _renderBtoFiltered(data) {
    const townLabel = data.town.replace(/\w\S*/g, w => w.charAt(0) + w.slice(1).toLowerCase());
    const flats = data.flats.filter(f => this.selectedFlatTypes.size === 0 || this.roomGroupsOfBto(f).some(g => this.selectedFlatTypes.has(g)));
    const comparison = (data.comparison || []).filter(c => this.roomFilterAllows(this.roomGroupOfHdb(c.resale_flat_type)));
    // Provisional notice: an "upcoming" launch's data comes from unofficial pre-launch
    // previews (no HDB Annex A exists yet) until it flips to "open"/"closed".
    const isProvisional = data.status === 'upcoming';

    const waitLabel = data.waiting_months ? `~${Math.floor(data.waiting_months / 12)}y ${data.waiting_months % 12}mo wait` : 'Wait TBD';
    document.getElementById('badge-trend').innerHTML = `⏳ ${waitLabel}`;
    const totalUnits = flats.reduce((s, f) => s + (f.units || 0), 0);
    document.getElementById('badge-volume').innerHTML = `<span class="w-2 h-2 rounded-full bg-orange-400"></span> ${totalUnits} total units`;

    // Stat cards — reuse the existing 4 slots, but relabel them: this page shows a
    // price range/wait/classification/town, not the resale median/psf/range/popular-type
    // those labels describe by default (_onResultsShown() restores the originals).
    this._setStatLabels('Price Range', 'Est. Wait', 'Classification', 'Town');

    const prices = flats.flatMap(f => [f.price_min, f.price_max]).filter(Boolean);
    document.getElementById('stat-median').textContent = prices.length
      ? `$${this.formatNumber(Math.min(...prices) / 1000)}k–$${this.formatNumber(Math.max(...prices) / 1000)}k` : '--';
    document.getElementById('stat-psf').textContent = waitLabel;
    document.getElementById('stat-range').textContent = data.classification || '--';
    document.getElementById('stat-popular').textContent = townLabel;

    // Flats table
    const priceCards = document.getElementById('price-type-cards');
    priceCards.innerHTML = flats.length ? flats.map(f => `
      <div class="bg-gray-100 dark:bg-dark-700 rounded-xl border border-orange-500/10 p-3">
        <div class="text-xs text-orange-500 dark:text-orange-300 mb-1">${f.bto_label}</div>
        <div class="text-base font-bold">${this.btoPriceRange(f) || 'Price TBD'}</div>
        <div class="text-xs text-gray-400 mt-0.5">${f.floor_area_sqm ? `${this.sqmToSqft(f.floor_area_sqm)} sqft` : 'Size not available'}</div>
        <div class="text-xs text-gray-600 dark:text-gray-500 mt-1">${f.units} units</div>
      </div>
    `).join('') : `<p class="text-sm text-gray-400 col-span-full">${data.flats.length ? 'No flats of the selected room type in this project.' : 'Flat details not yet released for this launch.'}</p>`;

    if (isProvisional) {
      priceCards.innerHTML += `<p class="text-xs text-amber-500 dark:text-amber-400 col-span-full mt-1">⚠️ Provisional — HDB has not yet released official project details or prices for this launch. Figures above are pre-launch estimates from third-party BTO trackers.</p>`;
    }

    // BTO vs nearby resale comparison
    const compContainer = document.getElementById('bto-comparison-container');
    if (compContainer) {
      if (comparison.length) {
        const rows = comparison.map(c => {
          const flat = data.flats.find(f => f.resale_flat_type === c.resale_flat_type);
          const label = c.resale_flat_type ? c.resale_flat_type.charAt(0) + c.resale_flat_type.slice(1).toLowerCase() : '';
          const btoRange = (flat && this.btoPriceRange(flat)) || 'TBD';
          const resaleRange = c.resale_median
            ? `$${this.formatNumber(c.resale_median)} <span class="text-gray-400 text-xs">($${this.formatNumber(c.resale_p25)}–$${this.formatNumber(c.resale_p75)})</span>` : '--';
          const discountBadge = c.discount_pct != null
            ? `<span class="${c.discount_pct > 0 ? 'text-green-500' : 'text-red-500'} font-semibold">${c.discount_pct > 0 ? '−' : '+'}${Math.abs(c.discount_pct)}%</span>` : '--';
          const basisNote = this.btoBasisNote(c, townLabel);
          const hdbQuoted = (data.hdb_quoted_resale || []).find(h => h.resale_flat_type === c.resale_flat_type);
          return `<tr>
            <td class="py-2 pr-2">${label}</td>
            <td class="py-2 pr-2">${btoRange}</td>
            <td class="py-2 pr-2">${resaleRange}</td>
            <td class="py-2 pr-2">${discountBadge}</td>
            <td class="py-2 pr-2 text-xs text-gray-400">${basisNote}${hdbQuoted ? `<br><span class="italic">HDB's quoted comparable at launch: $${this.formatNumber(hdbQuoted.min)}–$${this.formatNumber(hdbQuoted.max)}</span>` : ''}</td>
          </tr>`;
        }).join('');
        compContainer.innerHTML = `
          <h3 class="text-sm font-semibold mb-2">BTO vs Nearby Resale</h3>
          <div class="overflow-x-auto">
          <table class="w-full text-sm"><thead><tr class="text-left text-gray-400 text-xs">
            <th class="pb-1">Flat Type</th><th class="pb-1">BTO Price</th><th class="pb-1">Nearby Resale Median</th><th class="pb-1">Discount</th><th class="pb-1">Basis</th>
          </tr></thead><tbody>${rows}</tbody></table>
          </div>
          <p class="text-xs text-gray-400 mt-3">
            Indicative price ranges from HDB at launch, excluding grants; actual prices vary by unit.
            Resale figures are actual transactions of nearby flats with older leases — a new BTO has a
            full 99-year lease${data.waiting_months ? ` but a ${waitLabel}` : ''}. Not financial advice.
          </p>`;
      } else {
        compContainer.innerHTML = `<p class="text-sm text-gray-400">${data.comparison?.length ? 'No comparison for the selected room type.' : 'Details at launch.'}</p>`;
      }
    }

    this.renderBtoProjectResale(data);
  },

  /** Site pin plus nearby HDB sales (those follow the room buttons); the nearby fetch is cached per site */
  _loadBtoMap(data) {
    if (!(data.lat && data.lng)) {
      // Upcoming/unpriced launch — no site to plot yet
      document.getElementById('map-section')?.classList.add('hidden');
      return;
    }
    TransactionMap.loadBtoSite(data.lat, data.lng, this.lastResolvedData);
    const key = `${data.lat},${data.lng}`;
    const draw = hdbData => {
      if (this._btoData !== data || !this.lastResolvedData?.isBto) return; // user moved on while this loaded
      const txs = (hdbData.transactions || []).filter(tx => this.roomFilterAllows(this.roomGroupOfHdb(tx.flat_type)));
      if (txs.length > 0) TransactionMap.addNearbyHDB(txs);
      if (hdbData.nearby_projects && hdbData.nearby_projects.length > 0) {
        TransactionMap.addNearbyProjects(hdbData.nearby_projects, null);
      }
    };
    if (this._btoNearby?.key === key) return draw(this._btoNearby.data);
    API.getNearbyHDB(data.lat, data.lng).then(hdbData => {
      this._btoNearby = { key, data: hdbData };
      draw(hdbData);
    }).catch(err => {
      console.warn('Failed to load nearby transactions:', err.message);
    });
  },

  // The project's own resale transactions once it's past MOP (null project_resale → nothing shown)
  renderBtoProjectResale(data) {
    const container = document.getElementById('bto-resale-container');
    if (!container) return;
    // Follow the room buttons: keep only the selected groups' rows and recount from them
    const keep = t => this.roomFilterAllows(this.roomGroupOfHdb(t.flat_type));
    const r = data.project_resale && {
      ...data.project_resale,
      by_type: data.project_resale.by_type.filter(keep),
      transactions: data.project_resale.transactions.filter(keep),
    };
    if (r && this.selectedFlatTypes.size) r.total_count = r.by_type.reduce((n, t) => n + t.count, 0);
    // Studio Apartments: 30-year lease, can't be resold on the open market — explain the absence
    const studioOnly = data.flats.length > 0 && data.flats.every(f => /^Studio Apartment/i.test(f.bto_label));
    if (!r && studioOnly && data.status === 'closed') {
      container.innerHTML = `<p class="text-xs text-gray-400">Studio Apartments carry a 30-year lease and can't be resold on the open market — no resale transactions exist.</p>`;
      return;
    }
    if (!r) return;
    if (!r.by_type.length) {
      container.innerHTML = '<p class="text-xs text-gray-400">No resale transactions yet for the selected room type.</p>';
      return;
    }

    const typeLabel = t => t.charAt(0) + t.slice(1).toLowerCase();
    const summaryRows = r.by_type.map(t => {
      const change = t.change_pct != null
        ? `<span class="${t.change_pct >= 0 ? 'text-green-500' : 'text-red-500'} font-semibold">${t.change_pct >= 0 ? '+' : '−'}${Math.abs(t.change_pct)}%</span>` : '--';
      return `<tr>
        <td class="py-2 pr-2">${typeLabel(t.flat_type)}</td>
        <td class="py-2 pr-2">${t.launch_price_mid ? `$${this.formatNumber(t.launch_price_mid)}` : '--'}</td>
        <td class="py-2 pr-2">$${this.formatNumber(t.median_price)} <span class="text-gray-400 text-xs">($${this.formatNumber(t.min_price)}–$${this.formatNumber(t.max_price)})</span></td>
        <td class="py-2 pr-2">$${this.formatNumber(this.psmToPsf(t.median_psm))}</td>
        <td class="py-2 pr-2">${change}</td>
        <td class="py-2 pr-2 text-xs text-gray-400">${t.basis === '12m' ? `${t.count_12m} in last 12mo` : `${t.count} since MOP, latest ${this.formatMonth(t.latest_month)}`}</td>
      </tr>`;
    }).join('');

    const txRow = tx => `<tr>
      <td class="py-1.5 pr-2 text-gray-400 text-xs whitespace-nowrap">${this.formatMonth(tx.month)}</td>
      <td class="py-1.5 pr-2 whitespace-nowrap">Blk ${tx.block}</td>
      <td class="py-1.5 pr-2 whitespace-nowrap">${typeLabel(tx.flat_type)}</td>
      <td class="py-1.5 pr-2 text-xs whitespace-nowrap">${tx.storey_range || '--'}</td>
      <td class="py-1.5 pr-2 text-xs whitespace-nowrap">${this.sqmToSqft(tx.floor_area_sqm)} sqft</td>
      <td class="py-1.5 pr-2 font-semibold whitespace-nowrap">$${this.formatNumber(tx.resale_price)}</td>
      <td class="py-1.5 pr-2 text-xs whitespace-nowrap">$${this.formatNumber(this.psmToPsf(tx.price_per_sqm))}</td>
    </tr>`;
    const INITIAL = 10;
    const txs = r.transactions;

    container.innerHTML = `
      <h3 class="text-sm font-semibold mb-1">Resale Transactions at ${data.display_name}</h3>
      <p class="text-xs text-gray-400 mb-2">
        Past MOP · ${r.total_count} resale${r.total_count === 1 ? '' : 's'} since ${this.formatMonth(r.first_resale_month)}
      </p>
      <div class="overflow-x-auto">
      <table class="w-full text-sm"><thead><tr class="text-left text-gray-400 text-xs">
        <th class="pb-1">Flat Type</th><th class="pb-1">BTO Launch Price</th><th class="pb-1">Resale Median</th><th class="pb-1">$/sqft</th><th class="pb-1">vs Launch</th><th class="pb-1">Basis</th>
      </tr></thead><tbody>${summaryRows}</tbody></table>
      </div>
      <div class="overflow-x-auto mt-3">
      <table class="w-full text-sm"><thead><tr class="text-left text-gray-400 text-xs">
        <th class="pb-1">Month</th><th class="pb-1">Block</th><th class="pb-1">Type</th><th class="pb-1">Storey</th><th class="pb-1">Area</th><th class="pb-1">Price</th><th class="pb-1">$/sqft</th>
      </tr></thead><tbody id="bto-resale-rows">${txs.slice(0, INITIAL).map(txRow).join('')}</tbody></table>
      </div>
      ${txs.length > INITIAL ? `<button id="bto-resale-more" class="mt-2 text-xs text-blue-500 hover:underline">Show all ${txs.length} transactions</button>` : ''}
      <p class="text-xs text-gray-400 mt-3">
        "vs Launch" compares the resale median with the midpoint of HDB's indicative launch price range
        (excluding grants), not what any individual owner paid. Not financial advice.
      </p>`;

    document.getElementById('bto-resale-more')?.addEventListener('click', (e) => {
      document.getElementById('bto-resale-rows').innerHTML = txs.map(txRow).join('');
      e.target.remove();
    });
  },

  renderBtoIndex() {
    return this._navigate(async latest => {
      try {
        this._showBtoIndex(await latest(API.getBtoLaunches()));
      } catch (err) {
        if (err === SUPERSEDED) throw err;
        console.error('BTO list error:', err);
        this.showAlert(`Could not load the BTO launches: ${err.message}`);
        return false;
      }
    });
  },

  _showBtoIndex(data) {
    this._viewId++;
    document.getElementById('results-section')?.classList.add('hidden');
    document.getElementById('compare-section')?.classList.add('hidden');
    const section = document.getElementById('bto-index-section');
    section.classList.remove('hidden');
    section.innerHTML = data.launches.map(launch => {
      const statusClass = launch.status === 'open' ? 'bg-green-500/10 text-green-500'
        : launch.status === 'upcoming' ? 'bg-amber-500/10 text-amber-500'
        : 'bg-gray-500/10 text-gray-400';
      const cards = launch.projects.map(p => {
        const slug = (p.display_name || p.project || '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
        const prices = (p.flats || []).flatMap(f => [f.price_min, f.price_max]).filter(Boolean);
        const priceSpan = prices.length ? `$${this.formatNumber(Math.min(...prices) / 1000)}k–$${this.formatNumber(Math.max(...prices) / 1000)}k` : 'TBD';
        const wait = p.waiting_months ? `~${Math.round(p.waiting_months / 12)}y wait` : '';
        const townLabel = p.town.replace(/\w\S*/g, w => w.charAt(0) + w.slice(1).toLowerCase());
        return `<a href="/bto/${slug}" class="block bg-gray-100 dark:bg-dark-700 rounded-xl p-3 hover:border-orange-500/40 border border-transparent transition-colors">
          <div class="font-semibold text-sm">${p.display_name}</div>
          <div class="text-xs text-gray-400">${townLabel}${p.classification ? ` • ${p.classification}` : ''} • ${p.total_units} units</div>
          <div class="text-sm font-bold mt-1">${priceSpan}</div>
          <div class="text-xs text-gray-400">${wait}</div>
        </a>`;
      }).join('');
      return `<div class="mb-8">
        <h2 class="text-lg font-bold mb-3">${launch.label}
          <span class="text-xs font-normal px-2 py-0.5 rounded ${statusClass}">${launch.status}</span>
        </h2>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-3">${cards || '<p class="text-sm text-gray-400 col-span-full">No project details yet.</p>'}</div>
      </div>`;
    }).join('');
    this.updateSeoForSearch('bto-index', {});
  },

  // ─── Town comparison (/compare/<a>-vs-<b>[-vs-<c>][/<flat-type>]) ───────────

  COMPARE_FLAT_TYPES: { '2-room': '2 ROOM', '3-room': '3 ROOM', '4-room': '4 ROOM', '5-room': '5 ROOM' },
  // Tailwind classes matching Charts.seriesPalette, so each card's dot matches its trend line
  COMPARE_DOT_CLASSES: ['bg-brand-500', 'bg-purple-500', 'bg-amber-500'],
  _compare: null, // { towns: [...], flatType } for the comparison on screen

  _slugify(name) {
    return String(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  },

  _titleCase(str) {
    return String(str).replace(/\w\S*/g, w => w.charAt(0) + w.slice(1).toLowerCase());
  },

  /**
   * Parse a /compare/ path → { slugs, ftSlug, flatType } (slugs in URL order), or null when it
   * isn't a 2–3 distinct-town comparison with an optional known flat-type slug. Pure — town
   * slugs are resolved against the town list separately (_townFromSlug).
   */
  parseCompareRoute(path) {
    const m = String(path || '').match(/^\/compare\/([^/]+)(?:\/([^/]+))?\/?$/);
    if (!m) return null;
    const slugs = m[1].toLowerCase().split('-vs-');
    if (slugs.length < 2 || slugs.length > 3 || slugs.some(s => !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(s))) return null;
    if (new Set(slugs).size !== slugs.length) return null;
    const ftSlug = m[2] ? m[2].toLowerCase() : null;
    if (ftSlug && !this.COMPARE_FLAT_TYPES[ftSlug]) return null;
    return { slugs, ftSlug, flatType: ftSlug ? this.COMPARE_FLAT_TYPES[ftSlug] : null };
  },

  /** Canonical /compare/ path: town slugs sorted alphabetically, so a-vs-b and b-vs-a match */
  buildComparePath(towns, flatType = null) {
    const slugs = towns.map(t => this._slugify(t)).sort();
    const ftSlug = this._compareFtSlug(flatType);
    return `/compare/${slugs.join('-vs-')}${ftSlug ? `/${ftSlug}` : ''}`;
  },

  _compareFtSlug(flatType) {
    return flatType ? Object.keys(this.COMPARE_FLAT_TYPES).find(k => this.COMPARE_FLAT_TYPES[k] === flatType) || null : null;
  },

  _townFromSlug(slug) {
    return (this._towns || []).find(t => this._slugify(t) === slug) || null;
  },

  /** "+ Compare" select on HDB town results — lists every other town */
  _showCompareButton(town) {
    const sel = document.getElementById('compare-add-select');
    if (!sel || !town) return;
    sel.innerHTML = '<option value="">+ Compare</option>' + (this._towns || [])
      .filter(t => t !== town)
      .map(t => `<option value="${t}">${this._titleCase(t)}</option>`).join('');
    sel.value = '';
    sel.classList.remove('hidden');
    sel.onchange = () => {
      const other = sel.value;
      sel.value = '';
      if (!other) return;
      const flatType = this.selectedFlatTypes.size === 1 ? [...this.selectedFlatTypes][0] : null;
      this.track('compare_start', { town, other_town: other });
      this.loadCompare([town, other], flatType);
    };
  },

  /** Fetch /api/area-overview for each town in parallel, then render the comparison */
  loadCompare(towns, flatType = null) {
    return this._navigate(latest => this._openCompare(latest, towns, flatType));
  },

  async _openCompare(latest, towns, flatType) {
    const unique = [...new Set(towns)].sort((a, b) => this._slugify(a).localeCompare(this._slugify(b)));
    if (unique.length < 2 || unique.length > 3) return;
    const subtitle = document.getElementById('compare-subtitle');
    if (subtitle) subtitle.textContent = 'Loading…';
    try {
      const ftParam = flatType ? this.ROOM_GROUPS[flatType].join(',') : 'ALL';
      const results = await latest(Promise.all(unique.map(t => API.getAreaOverview(t, ftParam))));
      this.renderCompareResults(results, flatType);
    } catch (err) {
      if (err === SUPERSEDED) throw err;
      console.error('Compare error:', err);
      this.showAlert(`Comparison failed: ${err.message}`);
      return false;
    }
  },

  renderCompareResults(datas, flatType = null) {
    const towns = datas.map(d => d.town);
    this._compare = { towns, flatType };
    this.track('view_results', { result_type: 'compare', location: towns.join(' vs '), flat_type: flatType || 'ALL' });

    // Exclusive view — hide the single-area results and the BTO index
    this._viewId++;
    this.currentTown = null; // flat-type chips must not re-run a town search behind the comparison
    document.getElementById('results-section')?.classList.add('hidden');
    document.getElementById('bto-index-section')?.classList.add('hidden');
    const section = document.getElementById('compare-section');
    section.classList.remove('hidden');
    setTimeout(() => section.scrollIntoView({ behavior: 'smooth', block: 'start' }), 100);
    document.getElementById('new-search-fab')?.classList.remove('hidden');

    const names = towns.map(t => this._titleCase(t));
    const ftLabel = flatType ? this.roomLabel(flatType) : 'All flat types';
    document.getElementById('compare-title').textContent = names.join(' vs ');
    this._compare.subtitle = `${ftLabel} • HDB resale • Data as of ${this.formatMonth(datas[0]?.data_as_of)}`;
    document.getElementById('compare-share-btn').onclick = () => this.share();

    // Lowest $/sqft among towns with recent sales gets a badge (only meaningful with 2+)
    const psfs = datas.map(d => d.town_summary?.total_transactions_12m ? this.psmToPsf(d.town_summary.median_psm) : null);
    const valid = psfs.filter(p => p != null);
    const lowestPsf = valid.length > 1 ? Math.min(...valid) : null;
    const ftSlug = this._compareFtSlug(flatType);

    const fmtPct = (v) => {
      if (v === null || v === undefined || v === 0) return '<span class="text-gray-400">--</span>';
      const cls = v > 0 ? 'text-green-500 dark:text-green-400' : 'text-red-500 dark:text-red-400';
      return `<span class="${cls}">${v > 0 ? '+' : ''}${v}%</span>`;
    };
    const stat = (label, value) => `
      <div>
        <div class="text-xs text-gray-400 dark:text-gray-500 mb-0.5">${label}</div>
        <div class="text-lg sm:text-xl font-bold">${value}</div>
      </div>`;

    document.getElementById('compare-cards').innerHTML = datas.map((d, i) => {
      const ts = d.town_summary || {};
      const has = ts.total_transactions_12m > 0;
      const slug = this._slugify(d.town);
      const href = `/hdb/${slug}${ftSlug ? `/${ftSlug}` : ''}`;
      const removeBtn = datas.length > 2
        ? `<button data-remove-town="${d.town}" class="p-1 rounded-lg text-gray-400 hover:text-red-500 hover:bg-gray-100 dark:hover:bg-dark-700 transition-colors" aria-label="Remove ${names[i]}" title="Remove">
             <svg class="w-4 h-4" fill="none" stroke="currentColor" stroke-width="2" viewBox="0 0 24 24"><path stroke-linecap="round" d="M6 6l12 12M18 6L6 18"/></svg>
           </button>` : '';
      const badge = lowestPsf != null && psfs[i] === lowestPsf
        ? '<span class="badge-positive rounded-md px-2 py-0.5 text-xs font-semibold whitespace-nowrap shrink-0">Lowest $/sqft</span>' : '';
      return `
      <div class="bg-white dark:bg-dark-800 rounded-2xl border border-gray-200 dark:border-white/5 p-4 sm:p-6 shadow-xl shadow-gray-200/50 dark:shadow-black/50">
        <div class="flex items-start justify-between gap-2 mb-3">
          <div class="flex items-center gap-2 min-w-0">
            <span class="w-2.5 h-2.5 rounded-full shrink-0 ${this.COMPARE_DOT_CLASSES[i % this.COMPARE_DOT_CLASSES.length]}"></span>
            <a href="${href}" class="text-base sm:text-lg font-semibold truncate hover:text-brand-500 transition-colors">${names[i]}</a>
            ${badge}
          </div>
          ${removeBtn}
        </div>
        ${has ? `
        <div class="grid grid-cols-2 gap-3">
          ${stat('Median Price', `$${this.formatNumber(ts.median_price)}`)}
          ${stat('Median $/sqft', `$${this.formatNumber(this.psmToPsf(ts.median_psm))}`)}
          ${stat('1-Year Change', fmtPct(d.price_trend?.['1y_change']))}
          ${stat('Sales (12m)', this.formatNumber(ts.total_transactions_12m))}
          ${flatType ? '' : stat('Most Popular', ts.most_popular_type ? this._titleCase(ts.most_popular_type) : '--')}
        </div>` : `<p class="text-sm text-gray-400 dark:text-gray-500">No ${flatType ? this.roomLabel(flatType) + ' ' : ''}resale transactions in the last 12 months.</p>`}
      </div>`;
    }).join('');
    document.querySelectorAll('#compare-cards [data-remove-town]').forEach(btn => {
      btn.addEventListener('click', () => this.loadCompare(towns.filter(t => t !== btn.dataset.removeTown), flatType));
    });

    this._showCompareState();

    Charts.renderTrendChart({
      canvasId: 'compare-trend-chart',
      series: datas.map((d, i) => ({ label: names[i], data: d.trend_data || [] })),
    });

    // Canonical URL. Re-entering the same comparison in a different order (e.g. a hand-typed
    // /compare/b-vs-a, or back/forward onto it) normalises in place — pushing would trap Back.
    const path = this.buildComparePath(towns, flatType);
    const cur = this.parseCompareRoute(window.location.pathname);
    if (cur && window.location.pathname !== path &&
        [...cur.slugs].sort().join() === towns.map(t => this._slugify(t)).sort().join() &&
        (cur.flatType || null) === (flatType || null)) {
      history.replaceState({ type: 'compare', path }, '', path);
    }
    this.updateSeoForSearch('compare', { path });
  },

  _showCompareState() {
    if (!this._compare) return;
    document.getElementById('compare-subtitle').textContent = this._compare.subtitle;
    this.renderCompareControls();
  },

  /** "+ Add town" (up to 3) and flat-type selects for the comparison on screen */
  renderCompareControls() {
    const el = document.getElementById('compare-controls');
    if (!el || !this._compare) return;
    const { towns, flatType } = this._compare;
    const selCls = 'px-3 py-2 rounded-lg text-sm bg-gray-100 dark:bg-dark-700 border border-gray-200 dark:border-white/10 text-gray-700 dark:text-gray-200 hover:border-brand-500/50 cursor-pointer outline-none focus:border-brand-500 focus:ring-1 focus:ring-brand-500';
    const addOptions = (this._towns || []).filter(t => !towns.includes(t))
      .map(t => `<option value="${t}">${this._titleCase(t)}</option>`).join('');
    const ftOptions = [['', 'All flat types'], ...Object.values(this.COMPARE_FLAT_TYPES).map(ft => [ft, this.roomLabel(ft)])]
      .map(([v, l]) => `<option value="${v}"${(flatType || '') === v ? ' selected' : ''}>${l}</option>`).join('');
    el.innerHTML = `
      ${towns.length < 3 ? `<select id="compare-more-select" aria-label="Add a town to compare" class="${selCls}"><option value="">+ Add town</option>${addOptions}</select>` : ''}
      <select id="compare-ft-select" aria-label="Flat type" class="${selCls}">${ftOptions}</select>`;
    document.getElementById('compare-more-select')?.addEventListener('change', (e) => {
      if (e.target.value) this.loadCompare([...towns, e.target.value], flatType);
    });
    document.getElementById('compare-ft-select').addEventListener('change', (e) => {
      this.loadCompare(towns, e.target.value || null);
    });
  },

  estimateBedrooms(areaSqm, propertyType) {
    if (!areaSqm) return '--';
    const a = parseFloat(areaSqm);
    if (isNaN(a)) return '--';
    // Landed properties have different space usage
    const isLanded = this.LANDED_TYPES.includes(propertyType);
    if (isLanded) {
      if (a < 100) return '2-bed';
      if (a < 150) return '3-bed';
      if (a < 200) return '4-bed';
      if (a < 300) return '5-bed';
      return '6+ bed';
    }
    // Condo/Apartment
    if (a < 45) return 'Studio';
    if (a < 65) return '1-bed';
    if (a < 85) return '2-bed';
    if (a < 110) return '3-bed';
    if (a < 140) return '4-bed';
    if (a < 180) return '5-bed';
    return 'Penthouse';
  },

  formatMonth(monthStr) {
    if (!monthStr) return '--';
    const [y, m] = monthStr.split('-');
    const date = new Date(parseInt(y), parseInt(m) - 1);
    return date.toLocaleDateString('en-SG', { month: 'short', year: 'numeric' });
  },

  formatNumber(num) {
    if (num === null || num === undefined) return '--';
    return Math.round(num).toLocaleString('en-SG');
  },

  // Lease sort comparator; dir 1 = short → long, -1 = long → short. Freehold sorts as ∞ (the ∞ shown
  // in the Lease column; 999-yr leases rank just below it), unknown lease ("--") is last in both
  // directions, and ties (e.g. all freehold) go newest first.
  compareLease(a, b, dir) {
    const key = tx => tx.is_freehold ? Infinity : tx.remaining_lease_years;
    const x = key(a), y = key(b);
    if ((x == null) !== (y == null)) return x == null ? 1 : -1;
    if (x != null && x !== y) return x < y ? -dir : dir;
    return b.month.localeCompare(a.month);
  },

  // Lease-filter bucket. Freehold has no remaining lease, so it gets its own bucket; 999-yr
  // leaseholds stay numeric (→ fresh). Unknown lease matches no bucket (only "All Lease").
  leaseBucket(tx) {
    if (tx.is_freehold) return 'freehold';
    const lease = tx.remaining_lease_years;
    if (lease == null) return null;
    if (lease < 60) return 'short';
    if (lease < 80) return 'med';
    if (lease < 95) return 'long';
    return 'fresh';
  },

  // URA placeholder names that span many streets (keep in sync with GENERIC_PROJECT_NAMES in download_ura_data.py
  // and GENERIC_PRIVATE_PROJECTS in server/index.js)
  GENERIC_PRIVATE_PROJECTS: ['LANDED HOUSING DEVELOPMENT', 'RESIDENTIAL APARTMENTS'],

  // Row label/address for a private tx: the street is the real location, a generic project name is dropped.
  privateAddress(project, street) {
    const generic = this.GENERIC_PRIVATE_PROJECTS.includes(project) && street;
    return { block: generic ? '' : (project || '--'), street_name: street || '' };
  },

  // project_coords is keyed per (project, street) — a generic project has one point per street.
  coordKey(project, street) {
    return `${project || ''}|${street || ''}`.toUpperCase();
  },

  /** Which sales a BTO comparison uses; a new town is compared with the nearest flats in other towns */
  btoBasisNote({ resale_flat_type: type, comps_basis: basis, comps_count: count, comps_towns: towns, median_remaining_lease: lease }, townLabel) {
    if (!basis) return 'No comparable resale data found';
    if (basis === 'town') return `${count} sales across ${townLabel} in last 12mo`;
    const leaseNote = lease ? `, ~${lease}y lease left` : '';
    const metres = parseInt(basis);
    const names = (towns || []).map(t => this._titleCase(t)).join(', ').replace(/, ([^,]*)$/, ' and $1');
    const elsewhere = names && !towns.some(t => this._titleCase(t) === townLabel); // all of them in other towns
    if (metres <= 2000) return `${count} sales within ${basis}${elsewhere ? ` in ${names}` : ''} in last 12mo${leaseNote}`;
    return `Few or no recent ${type.toLowerCase()} sales in ${townLabel}, so: ${count} sales within ${metres / 1000}km in ${names} in last 12mo${leaseNote}`;
  },

  // Launch price range of a BTO flat. For many older launches we only have the "from" price.
  btoPriceRange({ price_min: min, price_max: max }) {
    if (min && max) return min === max ? `$${this.formatNumber(min)}` : `$${this.formatNumber(min)}–$${this.formatNumber(max)}`;
    if (min) return `From $${this.formatNumber(min)}`;
    return max ? `Up to $${this.formatNumber(max)}` : null;
  },

  sqmToSqft(sqm) {
    if (!sqm) return '--';
    return Math.round(parseFloat(sqm) * 10.7639);
  },

  psmToPsf(psm) {
    if (!psm) return null;
    return Math.round(parseFloat(psm) / 10.7639);
  },

  setLoadingProgress(pct) {
    const bar = document.getElementById('loading-bar');
    if (bar) bar.style.width = pct + '%';
  },

  // ===== AUTOCOMPLETE =====
  onAcInput() {
    const input = document.getElementById('search-input').value.trim();
    if (input.length === 0) { this.hideAc(); return; }

    clearTimeout(this._acDebounce);
    this._acDebounce = setTimeout(() => this.fetchAcResults(input), input.length >= 3 ? 200 : 0);
  },

  async fetchAcResults(query) {
    // Remember the latest query so a slower response for an older one can't overwrite the dropdown.
    this._acLatestQuery = query;
    const q = query.toUpperCase();
    const items = [];
    const streetsReq = query.length >= 3 ? API.searchStreets(query, 4).catch(() => null) : null;

    // 1. Match towns
    for (const town of (this._towns || [])) {
      if (town.includes(q) || q.includes(town)) {
        items.push({ type: 'town', label: town.replace(/\w\S*/g, w => w.charAt(0) + w.slice(1).toLowerCase()), value: town, icon: '🏘️' });
      }
      if (items.filter(i => i.type === 'town').length >= 5) break;
    }

    // 2. Match MRT stations — value ends in "MRT" so search() never confuses it with the town
    if (q.length >= 2) {
      await MrtNearest.load();
      const stationQ = q.replace(/\s+STATION$/, '');
      MrtNearest.mrtStations()
        .filter(s => `${s.name} MRT`.toUpperCase().includes(stationQ))
        .sort((a, b) => b.name.toUpperCase().startsWith(stationQ) - a.name.toUpperCase().startsWith(stationQ) || a.name.length - b.name.length)
        .slice(0, 4)
        .forEach(s => items.push({ type: 'mrt', label: `${s.name} MRT`, value: `${s.name} MRT`, icon: '🚇' }));
    }

    // 3. Match districts
    for (const label of (this._districts || [])) {
      if (label.toUpperCase().includes(q)) {
        const code = label.match(/D(\d+)/)?.[1]?.padStart(2, '0');
        items.push({ type: 'district', label, value: `D${code}`, icon: '📍' });
      }
      if (items.filter(i => i.type === 'district').length >= 3) break;
    }

    // 4. Search private projects (only if 3+ chars)
    if (query.length >= 3) {
      try {
        const results = await API.searchPrivateProjects(query, 5);
        for (const p of (results.projects || [])) {
          items.push({ type: 'project', label: p.project, sub: `D${p.district} · ${p.market_segment || ''}`, value: p.project, icon: '🏢' });
        }
      } catch (e) { /* ignore */ }
    }

    // 5. Match streets (requested above, alongside the other lookups)
    for (const s of (await streetsReq)?.streets || []) {
      items.push({ type: 'street', label: s.name, value: s.name, slug: s.slug, icon: '🛣️' });
    }

    // 6. Search BTO projects (only if 2+ chars — project names are short and specific)
    if (query.length >= 2) {
      try {
        const results = await API.searchBtoProjects(query, 6);
        for (const p of (results.projects || [])) {
          const townLabel = p.town.replace(/\w\S*/g, w => w.charAt(0) + w.slice(1).toLowerCase());
          items.push({ type: 'bto', label: p.display_name || p.project, sub: `${townLabel} · ${p.classification ? p.classification + ' ' : ''}BTO`, value: p.display_name || p.project, slug: (p.display_name || p.project).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, ''), icon: '🏗️' });
        }
      } catch (e) { /* ignore */ }
    }

    if (this._acLatestQuery !== query) return; // a newer query started while we were awaiting
    this._acItems = items;
    this._acIndex = -1;
    this.renderAc();
  },

  renderAc() {
    const dd = document.getElementById('autocomplete-dropdown');
    if (this._acItems.length === 0) { dd.classList.add('hidden'); return; }

    dd.classList.remove('hidden');
    dd.innerHTML = this._acItems.map((item, i) => `
      <div class="ac-item flex items-center gap-3 px-4 py-2.5 cursor-pointer hover:bg-gray-100 dark:hover:bg-white/5 transition-colors ${i === this._acIndex ? 'bg-gray-100 dark:bg-white/5' : ''}"
          data-index="${i}" onmousedown="App.selectAc(${i})">
        <span class="text-sm shrink-0">${item.icon}</span>
        <div class="flex-1 min-w-0">
          <div class="text-sm text-gray-900 dark:text-white truncate">${item.label}</div>
          ${item.sub ? `<div class="text-xs text-gray-500 truncate">${item.sub}</div>` : ''}
        </div>
        <span class="text-[10px] px-1.5 py-0.5 rounded ${item.type === 'town' ? 'bg-brand-500/10 text-brand-400' : item.type === 'district' ? 'bg-amber-500/10 text-amber-400' : item.type === 'mrt' ? 'bg-red-500/10 text-red-400' : item.type === 'bto' ? 'bg-orange-500/10 text-orange-400' : item.type === 'street' ? 'bg-green-500/10 text-green-400' : 'bg-purple-500/10 text-purple-400'}">${item.type}</span>
      </div>
    `).join('');
  },

  onAcKeydown(e) {
    const dd = document.getElementById('autocomplete-dropdown');
    if (dd.classList.contains('hidden') || this._acItems.length === 0) {
      if (e.key === 'Enter') { this.hideAc(); this.search(); }
      return;
    }

    if (e.key === 'ArrowDown') {
      e.preventDefault();
      this._acIndex = Math.min(this._acIndex + 1, this._acItems.length - 1);
      this.renderAc();
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      this._acIndex = Math.max(this._acIndex - 1, -1);
      this.renderAc();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      if (this._acIndex >= 0) {
        this.selectAc(this._acIndex);
      } else {
        this.hideAc();
        this.search();
      }
    } else if (e.key === 'Escape') {
      this.hideAc();
    }
  },

  async selectAc(index) {
    const item = this._acItems[index];
    if (!item) return;
    document.getElementById('search-input').value = item.value;
    this.hideAc();
    // BTO picks open by exact slug: the label is the display_name, not the project key /api/resolve matches.
    // Track only on success — on a miss, search() fires its own 'search' event (no double count).
    if (item.type === 'bto' && item.slug) {
      return this._navigate(async latest => {
        if (!await this._openBtoBySlug(item.slug, latest)) return latest.handOver(() => this.search());
        this.track('search', { search_type: 'bto', query: item.value });
      });
    }
    if (item.type === 'street') { this.search({ street: item.slug }); return; }
    this.search();
  },

  hideAc() {
    const dd = document.getElementById('autocomplete-dropdown');
    dd.classList.add('hidden');
    this._acItems = [];
    this._acIndex = -1;
  },

  showError(message) {
    const overlay = document.getElementById('loading-overlay');
    overlay.innerHTML = `
      <div class="text-center px-4">
        <div class="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-red-500/10 mb-4">
          <svg class="w-8 h-8 text-red-400" fill="none" stroke="currentColor" viewBox="0 0 24 24"><path stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M12 9v2m0 4h.01m-6.938 4h13.856c1.54 0 2.502-1.667 1.732-2.5L13.732 4c-.77-.833-1.964-.833-2.732 0L3.34 16.5c-.77.833.192 2.5 1.732 2.5z"/></svg>
        </div>
        <h2 class="text-xl font-bold mb-2">Something went wrong</h2>
        <p class="text-gray-400 mb-4 max-w-md">${message}</p>
        <button onclick="location.reload()" class="px-4 py-2 bg-brand-600 rounded-lg text-sm font-medium hover:bg-brand-500 transition-colors">Try Again</button>
      </div>
    `;
  },

  showAlert(message) {
    document.querySelectorAll('.app-alert').forEach(el => el.remove());
    const alert = document.createElement('div');
    alert.className = 'app-alert fixed top-20 left-1/2 -translate-x-1/2 z-50 bg-white dark:bg-dark-800 border border-red-500/30 text-red-600 dark:text-red-300 px-6 py-3 rounded-xl shadow-lg text-sm font-medium';
    alert.textContent = message;
    document.body.appendChild(alert);
    setTimeout(() => {
      alert.style.opacity = '0';
      alert.style.transition = 'opacity 0.3s';
      setTimeout(() => alert.remove(), 300);
    }, 4000);
  },
};

document.addEventListener('DOMContentLoaded', () => App.init());