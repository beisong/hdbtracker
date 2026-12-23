/**
 * WorthIt — API Client
 * 
 * API_BASE is set in public/config.js (different values for local dev vs Cloudflare Pages)
 * Falls back to empty string (same-origin) if not set.
 */

const API = {
  baseUrl: typeof API_BASE !== 'undefined' ? API_BASE : '',

  async getStatus() {
    const resp = await fetch(`${this.baseUrl}/api/status`);
    if (!resp.ok) throw new Error('Failed to get status');
    return resp.json();
  },

  async sendFeedback(payload) {
    const resp = await fetch(`${this.baseUrl}/api/feedback`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
    if (!resp.ok) throw new Error('Failed to send feedback');
    return resp.json();
  },

  async getTowns() {
    const resp = await fetch(`${this.baseUrl}/api/towns`);
    if (!resp.ok) throw new Error('Failed to fetch towns');
    return resp.json();
  },

  async resolve(query) {
    const resp = await fetch(`${this.baseUrl}/api/resolve?q=${encodeURIComponent(query)}`);
    if (!resp.ok) throw new Error('Failed to resolve');
    return resp.json();
  },

  async getAreaOverview(town, flatType = 'ALL', street = null, lat = null, lng = null) {
    const params = new URLSearchParams({ town, flat_type: flatType });
    if (lat != null && lng != null) { params.set('lat', lat); params.set('lng', lng); }
    else if (street) params.set('street', street);
    const resp = await fetch(`${this.baseUrl}/api/area-overview?${params}`);
    if (!resp.ok) throw new Error('Failed to get area overview');
    return resp.json();
  },

  /** HDB and private overviews for sales within 800m of a point (MRT station search) */
  async getStationOverview(lat, lng, flatType = 'ALL') {
    const [hdb, priv] = await Promise.all([
      `/api/area-overview?${new URLSearchParams({ lat, lng, flat_type: flatType })}`,
      `/api/private/district-overview?${new URLSearchParams({ lat, lng })}`,
    ].map(async path => {
      const resp = await fetch(this.baseUrl + path);
      if (!resp.ok) throw new Error('Failed to get station overview');
      return resp.json();
    }));
    return { hdb, priv };
  },

  /** HDB and private overviews for sales within 300m of a street (name or slug); null if there is no such street */
  async getStreetOverview(street, flatType = 'ALL') {
    const params = new URLSearchParams({ near_street: street, flat_type: flatType });
    const [hdb, priv] = await Promise.all(['/api/area-overview', '/api/private/district-overview'].map(async path => {
      const resp = await fetch(`${this.baseUrl}${path}?${params}`);
      if (resp.status === 404) return null;
      if (!resp.ok) throw new Error('Failed to get street overview');
      return resp.json();
    }));
    return hdb && priv ? { hdb, priv } : null;
  },

  async searchStreets(query, limit = 4) {
    const resp = await fetch(`${this.baseUrl}/api/streets?${new URLSearchParams({ q: query, limit: String(limit) })}`);
    if (!resp.ok) throw new Error('Failed to search streets');
    return resp.json();
  },

  // Private property endpoints
  async searchPrivateProjects(query, limit = 10) {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    const resp = await fetch(`${this.baseUrl}/api/private/projects?${params}`);
    if (!resp.ok) throw new Error('Failed to search projects');
    return resp.json();
  },

  // Valuation — pass { postal } or { block, street }; add price/flat_type/storey_range/area_sqm for a full check
  async getValuation(params) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) {
      if (v !== null && v !== undefined && v !== '') qs.set(k, String(v));
    }
    const resp = await fetch(`${this.baseUrl}/api/valuation?${qs}`);
    if (!resp.ok) throw new Error('Failed to get valuation');
    return resp.json();
  },

  // BTO launches
  async getBtoLaunches() {
    const resp = await fetch(`${this.baseUrl}/api/bto/launches`);
    if (!resp.ok) throw new Error('Failed to fetch BTO launches');
    return resp.json();
  },

  async searchBtoProjects(query, limit = 10) {
    const params = new URLSearchParams({ q: query, limit: String(limit) });
    const resp = await fetch(`${this.baseUrl}/api/bto/projects?${params}`);
    if (!resp.ok) throw new Error('Failed to search BTO projects');
    return resp.json();
  },

  async getBtoProjectOverview(project) {
    const params = new URLSearchParams({ project });
    const resp = await fetch(`${this.baseUrl}/api/bto/project-overview?${params}`);
    if (!resp.ok) throw new Error('Failed to get BTO project overview');
    return resp.json();
  },

  /** Resolve a /bto/<slug> deep link to its exact project (returns null if no project matches) */
  async getBtoProjectOverviewBySlug(slug) {
    const params = new URLSearchParams({ slug });
    const resp = await fetch(`${this.baseUrl}/api/bto/project-overview?${params}`);
    if (resp.status === 404) return null;
    if (!resp.ok) throw new Error('Failed to get BTO project overview');
    return resp.json();
  },

  async getNearbyHDB(lat, lng) {
    const params = new URLSearchParams({ lat: String(lat), lng: String(lng) });
    const resp = await fetch(`${this.baseUrl}/api/nearby-hdb?${params}`);
    if (!resp.ok) throw new Error('Failed to fetch nearby HDB');
    return resp.json();
  },

  async getPrivateProjectOverview(project, propertyType = null) {
    const params = new URLSearchParams({ project });
    if (propertyType) params.set('property_type', propertyType);
    const resp = await fetch(`${this.baseUrl}/api/private/project-overview?${params}`);
    if (!resp.ok) throw new Error('Failed to get project overview');
    return resp.json();
  },

  /** Resolve a /private/<slug> deep link to its exact project (returns { found: false } if none) */
  async getPrivateProjectOverviewBySlug(slug) {
    const params = new URLSearchParams({ slug });
    const resp = await fetch(`${this.baseUrl}/api/private/project-overview?${params}`);
    if (!resp.ok) throw new Error('Failed to get project overview');
    return resp.json();
  },

  /** Title/description/canonical for a route — same values bots get (head=1 skips page content) */
  async getSeoMetadata(route) {
    const params = new URLSearchParams({ route, head: '1' });
    const resp = await fetch(`${this.baseUrl}/api/seo/metadata?${params}`);
    if (!resp.ok) throw new Error('Failed to get page metadata');
    return resp.json();
  },

  async getPrivatePropertyTypes() {
    const resp = await fetch(`${this.baseUrl}/api/private/property-types`);
    if (!resp.ok) throw new Error('Failed to fetch property types');
    return resp.json();
  },

  // District summary for HDB town pages
  async getDistrictSummary(districts) {
    const params = new URLSearchParams({ districts: districts.join(',') });
    const resp = await fetch(`${this.baseUrl}/api/private/district-summary?${params}`);
    if (!resp.ok) throw new Error('Failed to get district summary');
    return resp.json();
  },

  // Full district overview for district search
  async getDistrictOverview(district) {
    const params = new URLSearchParams({ district });
    const resp = await fetch(`${this.baseUrl}/api/private/district-overview?${params}`);
    if (!resp.ok) throw new Error('Failed to get district overview');
    return resp.json();
  },

  // SEO endpoints (used by Cloudflare Pages Function, not typically called from client)
  async getSeoMetadata(route) {
    const resp = await fetch(`${this.baseUrl}/api/seo/metadata?route=${encodeURIComponent(route)}`);
    if (!resp.ok) throw new Error('Failed to get SEO metadata');
    return resp.json();
  },

  async getSeoSitemap() {
    const resp = await fetch(`${this.baseUrl}/api/seo/sitemap`);
    if (!resp.ok) throw new Error('Failed to get sitemap');
    return resp.json();
  },
};
