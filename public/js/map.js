/**
 * WorthIt — Map Module
 * Combines TransactionMap (transaction markers, geocoding)
 * MrtNearest (nearest-station labels) and MrtOverlay (MRT/LRT lines and stations).
 */

// ============================================================
// Transaction Map
// ============================================================

const TransactionMap = {
  map: null,
  markers: [],
  addressMarkers: {},  // address key → { marker, originalStyle }
  _highlightedMarker: null,
  _tileLayer: null,

  isDark() {
    return document.documentElement.classList.contains('dark');
  },

  /** Get CSS variable value for use in inline styles */
  cssVar(name) {
    return getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  },

  /** Swap map tiles when theme changes */
  updateTheme() {
    if (!this.map) return;
    if (this._tileLayer) {
      this.map.removeLayer(this._tileLayer);
    }
    const dark = this.isDark();
    // CARTO requires an API key on this tile endpoint since Aug 2026 — see config.js.
    const keyParam = typeof CARTO_API_KEY !== 'undefined' ? `?key=${CARTO_API_KEY}` : '';
    const tileUrl = dark
      ? `https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png${keyParam}`
      : `https://{s}.basemaps.cartocdn.com/light_all/{z}/{x}/{y}{r}.png${keyParam}`;
    this._tileLayer = L.tileLayer(tileUrl, {
      attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OSM</a> &copy; <a href="https://carto.com/">CARTO</a>',
      subdomains: 'abcd',
      maxZoom: 19,
    }).addTo(this.map);
    // Move tile layer to bottom
    this._tileLayer.bringToBack();
  },

  loadPreGeocoded(transactions, lat, lng, resolvedData, streetPositions = []) {
    // Private project: the pin holds the sales of the street it stands on (the nearest one: a postal search
    // pins the building, not the project's own position) and those without a position. Other streets get markers.
    const distance = spot => Math.hypot(spot.lat - lat, spot.lng - lng);
    const nearest = Math.min(...streetPositions.map(distance));
    const markerData = transactions.map(tx => (tx.lat == null || distance(tx) <= nearest ? { ...tx, lat, lng } : tx));
    const mapCount = document.getElementById('map-count');
    if (mapCount) mapCount.textContent = `— ${markerData.length} transactions mapped`;
    this.render(markerData, resolvedData);
  },

  loadBtoSite(lat, lng, resolvedData) {
    // A BTO project has no transactions of its own — init the map with an empty
    // marker set and just the project pin (via render()'s isBto branch).
    const mapCount = document.getElementById('map-count');
    if (mapCount) mapCount.textContent = '— BTO site location';
    this.render([], resolvedData);
  },

  /** Groups sales by address; table rows use the same key to find their marker */
  addressKey({ block, street_name }) {
    return `${block || ''} ${street_name || ''}`.trim().toUpperCase();
  },

  addNearbyHDB(transactions) {
    // Add nearby HDB transactions to an existing map (after private project render).
    // Transactions already carry lat/lng from the server — no geocoding needed.
    if (!this.map || !transactions || transactions.length === 0) return;

    const markerData = transactions.filter(tx => tx.lat != null && tx.lng != null).slice(0, 200);

    try {

      // Group by address
      const addressGroups = {};
      for (const tx of markerData) {
        const key = this.addressKey(tx);
        if (!addressGroups[key]) addressGroups[key] = [];
        addressGroups[key].push(tx);
      }

      // Compute overall median price_per_sqm for deal-score coloring
      const allPsm = markerData.map(m => m.price_per_sqm || 0).sort((a, b) => a - b);
      const nearbyMedianPsm = allPsm[Math.floor(allPsm.length / 2)] || 0;

      // Add markers for each HDB address
      const bounds = [];
      for (const [addrKey, txList] of Object.entries(addressGroups)) {
        const first = txList[0];
        txList.sort((a, b) => (b.month || '').localeCompare(a.month || ''));
        const recent = txList[0];

        const style = this.getValueStyle(recent.price_per_sqm || 0, nearbyMedianPsm);
        const marker = L.circleMarker([first.lat, first.lng], {
          radius: Math.min(10, 6 + txList.length * 0.3),
          fillColor: style.color,
          color: '#fff',
          weight: 1,
          opacity: 0.8,
          fillOpacity: 0.75,
        }).addTo(this.map);

        const txRows = txList.slice(0, 10).map((tx, i) => `
          <div style="padding:3px 0; ${i > 0 ? 'border-top:1px solid var(--popup-border);' : ''}">
            <div style="display:flex; justify-content:space-between;">
              <span style="color:var(--popup-muted); font-size:10px;">${App.formatMonth(tx.month)}</span>
              <span style="font-weight:600; color:var(--popup-price); font-size:11px;">$${App.formatNumber(tx.resale_price)}</span>
            </div>
            <div style="font-size:10px; color:var(--popup-muted);">${this.shortType(tx.flat_type)} · ${App.sqmToSqft(tx.floor_area_sqm)}sqft · $${App.formatNumber(App.psmToPsf(tx.price_per_sqm))}/sqft</div>
          </div>`).join('');

        marker.bindPopup(`
          <div style="font-family:Inter,system-ui,sans-serif; font-size:11px; line-height:1.4; min-width:160px; max-height:250px; overflow-y:auto;">
            <div style="font-weight:700; font-size:12px; margin-bottom:2px;">🏠 ${addrKey}</div>
            <div style="color:var(--popup-muted); font-size:10px; margin-bottom:4px;">HDB · ${txList.length} transaction${txList.length > 1 ? 's' : ''}${recent.remaining_lease_years ? ` · ${Math.round(recent.remaining_lease_years)}y lease` : ''}</div>
            ${txRows}
          </div>
        `, { maxHeight: 250 });

        this.markers.push(marker);
        bounds.push([first.lat, first.lng]);
      }

      // Expand map bounds to include HDB markers
      if (bounds.length > 0 && this.map) {
        const existingBounds = this.map.getBounds();
        for (const b of bounds) existingBounds.extend(b);
        this.map.fitBounds(existingBounds, { padding: [30, 30], maxZoom: 16 });
      }

      // Update count
      const mapCount = document.getElementById('map-count');
      if (mapCount) {
        const currentText = mapCount.textContent || '';
        mapCount.textContent = `${currentText} (+${markerData.length} HDB nearby)`;
      }

    } catch (err) {
      console.warn('Failed to add nearby HDB markers:', err.message);
    }
  },

  addNearbyProjects(projects, currentProject) {
    // Add nearby private project markers (coordinates already known)
    if (!this.map || !projects || projects.length === 0) return;

    // Compute median avg_psm across all nearby projects for deal-score coloring
    const projectPsm = projects
      .filter(p => (!currentProject || p.project !== currentProject) && p.latitude && p.longitude && p.avg_psm)
      .map(p => p.avg_psm)
      .sort((a, b) => a - b);
    const nearbyProjectMedianPsm = projectPsm[Math.floor(projectPsm.length / 2)] || 0;

    const bounds = [];
    for (const proj of projects) {
      // Skip the currently-viewed project
      if (currentProject && proj.project === currentProject) continue;
      if (!proj.latitude || !proj.longitude) continue;

      // Unnamed sales go by their street: URA's placeholder name covers hundreds of streets
      const address = App.privateAddress(proj.project, proj.street_name);
      const name = address.block || address.street_name;
      const place = [address.block && address.street_name, `D${proj.district}`, proj.market_segment].filter(Boolean).join(' · ');

      const style = this.getValueStyle(proj.avg_psm || 0, nearbyProjectMedianPsm);
      const marker = L.circleMarker([proj.latitude, proj.longitude], {
        radius: Math.min(10, 5 + Math.sqrt(proj.tx_count || 1)),
        fillColor: style.color,
        color: '#a855f7',
        weight: 2,
        opacity: 0.8,
        fillOpacity: 0.75,
      }).addTo(this.map);

      // Build popup with recent transactions
      let popupHtml = `
        <div style="font-family:Inter,system-ui,sans-serif; font-size:11px; line-height:1.4; min-width:180px; max-height:280px; overflow-y:auto;">
          <div style="font-weight:700; font-size:12px; margin-bottom:2px; color:#a855f7;">🏢 ${name}</div>
          <div style="color:var(--popup-muted); font-size:10px; margin-bottom:4px;">${place}${proj.recent_transactions && proj.recent_transactions[0] && proj.recent_transactions[0].remaining_lease_years ? ` · ${Math.round(proj.recent_transactions[0].remaining_lease_years)}y lease` : ''}</div>
          <div style="display:flex; justify-content:space-between;">
            <span style="font-size:11px;">${proj.tx_count} transactions</span>
            <span style="font-weight:600; font-size:11px; color:#a855f7;">$${App.formatNumber(App.psmToPsf(proj.avg_psm))}/sqft</span>
          </div>
          <div style="font-size:10px; color:var(--popup-muted); margin-top:2px;">Avg: $${App.formatNumber(proj.avg_price)}</div>`;

      if (proj.recent_transactions && proj.recent_transactions.length > 0) {
        popupHtml += `<div style="margin-top:6px; border-top:1px solid var(--popup-border); padding-top:6px;">`;
        proj.recent_transactions.forEach((tx, i) => {
          popupHtml += `
            <div style="padding:3px 0; ${i > 0 ? 'border-top:1px solid var(--popup-border);' : ''}">
              <div style="display:flex; justify-content:space-between;">
                <span style="color:var(--popup-muted); font-size:10px;">${App.formatMonth(tx.month)}</span>
                <span style="font-weight:600; color:#a855f7; font-size:11px;">$${App.formatNumber(tx.resale_price)}</span>
              </div>
              <div style="font-size:10px; color:var(--popup-muted);">${this.shortType(tx.property_type || '')} · ${App.sqmToSqft(tx.floor_area_sqm)}sqft · $${App.formatNumber(App.psmToPsf(tx.price_per_sqm))}/sqft</div>
            </div>`;
        });
        popupHtml += `</div>`;
      }

      popupHtml += `</div>`;
      marker.bindPopup(popupHtml, { maxHeight: 280 });

      this.markers.push(marker);
      this.addressMarkers[this.addressKey(address)] = {
        marker,
        originalStyle: {
          radius: Math.min(10, 5 + Math.sqrt(proj.tx_count || 1)),
          fillColor: style.color,
          color: '#a855f7',
          weight: 2,
          opacity: 0.8,
          fillOpacity: 0.75,
        }
      };
      bounds.push([proj.latitude, proj.longitude]);
    }

    // Expand bounds
    if (bounds.length > 0 && this.map) {
      const existingBounds = this.map.getBounds();
      for (const b of bounds) existingBounds.extend(b);
      this.map.fitBounds(existingBounds, { padding: [30, 30], maxZoom: 16 });
    }
  },

  async load(transactions, resolvedData) {
    const mapLoading = document.getElementById('map-loading');
    const mapCount = document.getElementById('map-count');

    if (mapLoading) mapLoading.style.display = 'flex';

    try {
      // Coords come from the server (hdb_block_coords); transactions without them aren't plotted.
      const markerData = transactions.filter(tx => tx.lat && tx.lng);

      if (mapCount) mapCount.textContent = `— ${markerData.length} transactions mapped`;

      this.render(markerData, resolvedData);

    } catch (err) {
      console.error('Map loading error:', err);
      const mapCount = document.getElementById('map-count');
      if (mapCount) mapCount.textContent = '— Map unavailable';
      const mapLoading = document.getElementById('map-loading');
      if (mapLoading) mapLoading.style.display = 'none';
    }
  },

  render(markerData, resolvedData) {
    const mapLoading = document.getElementById('map-loading');
    const container = document.getElementById('map-container');

    // Destroy existing map
    if (this.map) {
      this.map.remove();
      this.map = null;
    }
    this.markers = [];
    this.addressMarkers = {};
    this._highlightedMarker = null;
    this._tileLayer = null;

    // Initialize Leaflet map
    this.map = L.map(container, {
      zoomControl: true,
      scrollWheelZoom: window.innerWidth >= 640,
    }).setView([1.3521, 103.8198], 13);

    // Nearest-MRT line on every popup (computed on open; stations fetched once)
    this.map.on('popupopen', e => MrtNearest.decoratePopup(e.popup));
    MrtNearest.load();

    // Add themed tiles
    this.updateTheme();

    const bounds = [];

    // Street search: the street itself, drawn first so sales markers sit on top of it
    if (resolvedData?.lines?.length) {
      L.polyline(resolvedData.lines, { color: '#ef4444', weight: 7, opacity: 0.55 })
        .bindTooltip(resolvedData.name, { sticky: true }).addTo(this.map);
      bounds.push(...resolvedData.lines.flat());
    }

    // Calculate per-type+lease-tier median $/sqft for value-based coloring
    const tierPsf = {};
    const typePsf = {};
    for (const tx of markerData) {
      const t = tx.flat_type || 'UNKNOWN';
      const tier = this.leaseTierOf(tx);
      const key = `${t}|${tier}`;
      if (!tierPsf[key]) tierPsf[key] = [];
      tierPsf[key].push(tx.price_per_sqm || 0);
      if (!typePsf[t]) typePsf[t] = [];
      typePsf[t].push(tx.price_per_sqm || 0);
    }
    const tierMedianPsf = {};
    for (const [key, vals] of Object.entries(tierPsf)) {
      if (vals.length >= 5) {
        const sorted = [...vals].sort((a, b) => a - b);
        tierMedianPsf[key] = sorted[Math.floor(sorted.length / 2)];
      }
    }
    const typeMedianPsf = {};
    for (const [t, vals] of Object.entries(typePsf)) {
      const sorted = [...vals].sort((a, b) => a - b);
      typeMedianPsf[t] = sorted[Math.floor(sorted.length / 2)] || 0;
    }
    const overallPsf = markerData.map(m => m.price_per_sqm || 0).sort((a, b) => a - b);
    const overallMedianPsf = overallPsf[Math.floor(overallPsf.length / 2)] || 0;

    // Group transactions by address for combined popups
    const addressGroups = {};
    for (const tx of markerData) {
      const key = this.addressKey(tx);
      if (!addressGroups[key]) addressGroups[key] = [];
      addressGroups[key].push(tx);
    }

    // Add one marker per unique address with all transactions in popup
    // For private projects, skip circle markers at the same location as the search pin
    const isPrivatePinned = resolvedData && resolvedData.isPrivate && resolvedData.lat && resolvedData.lng;
    let privateProjectTxs = null;
    let searchedBlockMarker = null; // postal search: the block's own marker doubles as the search pin
    for (const [addrKey, txList] of Object.entries(addressGroups)) {
      const first = txList[0];
      // Skip if this is a private project marker at the pin location — save txs for pin popup
      if (isPrivatePinned &&
          Math.abs(first.lat - resolvedData.lat) < 0.0001 &&
          Math.abs(first.lng - resolvedData.lng) < 0.0001) {
        privateProjectTxs = [...(privateProjectTxs || []), ...txList].sort((a, b) => (b.month || '').localeCompare(a.month || ''));
        continue;
      }

      // Sort by date descending (newest first)
      txList.sort((a, b) => (b.month || '').localeCompare(a.month || ''));

      const recent = txList[0];
      // Deal score coloring (both HDB and private): green → blue → red
      const t = recent.flat_type || 'UNKNOWN';
      const tier = this.leaseTierOf(recent);
      const key = `${t}|${tier}`;
      const medianPsm = tierMedianPsf[key] || typeMedianPsf[t] || overallMedianPsf;
      const style = this.getValueStyle(recent.price_per_sqm || 0, medianPsm);
      const markerColor = style.color;
      const radius = style.radius;
      // Border: purple ring for private, white for HDB
      const isPrivate = recent.is_private || resolvedData?.isPrivate; // a project page draws only its own sales here
      const isSearched = this.isSearchedBlock(addrKey, resolvedData);
      const borderColor = isSearched ? '#ef4444' : isPrivate ? '#a855f7' : '#fff';
      const borderWeight = isSearched || isPrivate ? 4 : 1;
      const markerRadius = isSearched ? 12 : isPrivate ? radius + 2 : radius;

      const marker = L.circleMarker([first.lat, first.lng], {
        radius: markerRadius,
        fillColor: markerColor,
        color: borderColor,
        weight: borderWeight,
        opacity: 0.9,
        fillOpacity: 0.85,
      }).addTo(this.map);

      // Build popup with all transactions using CSS variables
      const txRows = txList.map((tx, i) => {
        const priceColor = i === 0 ? 'var(--popup-price)' : 'var(--popup-price-secondary)';
        return `
          <div style="padding:4px 0; ${i > 0 ? 'border-top:1px solid var(--popup-border);' : ''}">
            <div style="display:flex; justify-content:space-between; align-items:center;">
              <span style="color:var(--popup-muted); font-size:11px;">${App.formatMonth(tx.month)}</span>
              <span style="font-weight:700; color:${priceColor}; font-size:13px;">$${App.formatNumber(tx.resale_price)}</span>
            </div>
            <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:2px; font-size:11px; margin-top:2px;">
              <span>${this.shortType(tx.flat_type)} · ${App.sqmToSqft(tx.floor_area_sqm)}sqft</span>
              <span>$${App.formatNumber(App.psmToPsf(tx.price_per_sqm))}/sqft</span>
            </div>
            <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:2px; font-size:11px; color:var(--popup-muted);">
              <span>Floor: ${tx.storey_range || '--'}</span>
              <span>Lease: ${tx.remaining_lease_years ? Math.round(tx.remaining_lease_years) + 'y' : '--'}</span>
            </div>
          </div>`;
      }).join('');

      const popupContent = `
        <div style="font-family:Inter,system-ui,sans-serif; font-size:12px; line-height:1.5; min-width:180px; max-height:300px; overflow-y:auto;">
          ${isSearched ? '<div style="font-weight:700; font-size:11px; color:#ef4444;">📍 Your Search Location</div>' : ''}
          <div style="font-weight:700; font-size:13px; margin-bottom:2px;">${addrKey}</div>
          <div style="color:var(--popup-muted); font-size:11px; margin-bottom:6px;">${txList.length} transaction${txList.length > 1 ? 's' : ''}${recent.remaining_lease_years ? ` · ${Math.round(recent.remaining_lease_years)}y lease` : ''}</div>
          ${txRows}
        </div>
      `;
      marker.bindPopup(popupContent, { maxHeight: 300 });
      this.markers.push(marker);
      this.addressMarkers[addrKey] = { marker, originalStyle: { radius: markerRadius, fillColor: markerColor, color: borderColor, weight: borderWeight, opacity: 0.9, fillOpacity: 0.85 } };
      if (isSearched) searchedBlockMarker = marker;
      bounds.push([first.lat, first.lng]);
    }
    searchedBlockMarker?.bringToFront();

    // Add pin for search location or private project
    if (!searchedBlockMarker && resolvedData && resolvedData.lat && resolvedData.lng) {
      const isPrivate = resolvedData.isPrivate;
      const isBto = resolvedData.isBto;
      const pinColor = isBto ? '#f59e0b' : isPrivate ? '#a855f7' : '#ef4444';
      const pinShadow = isBto ? 'rgba(245,158,11,0.5)' : isPrivate ? 'rgba(168,85,247,0.5)' : 'rgba(239,68,68,0.5)';
      const pinLabel = isBto ? '🏗️ BTO Site' : isPrivate ? '🏢 Project Location' : resolvedData.isMrt ? '🚇 MRT Station' : '📍 Your Search Location';

      const postalMarker = L.marker([resolvedData.lat, resolvedData.lng], {
        icon: L.divIcon({
          className: '',
          html: `<div style="
            background: ${pinColor};
            border: 3px solid #fff;
            border-radius: 50%;
            width: 20px;
            height: 20px;
            box-shadow: 0 2px 8px ${pinShadow};
          "></div>`,
          iconSize: [20, 20],
          iconAnchor: [10, 10],
        }),
      }).addTo(this.map);

      const locationName = resolvedData.projectName || resolvedData.address || resolvedData.input || '';
      let pinPopupHtml = `
        <div ${resolvedData.isMrt ? 'data-mrt-station ' : ''}style="font-family:Inter,system-ui,sans-serif; font-size:12px; line-height:1.5; min-width:180px; max-height:300px; overflow-y:auto;">
          <div style="font-weight:700; font-size:13px; margin-bottom:4px; color:${pinColor};">${pinLabel}</div>
          <div>${locationName}</div>`;

      // If we saved private project transactions, show them in the pin popup
      if (privateProjectTxs && privateProjectTxs.length > 0) {
        pinPopupHtml += `
          <div style="color:var(--popup-muted); font-size:11px; margin-top:4px; margin-bottom:6px;">${privateProjectTxs.length} transaction${privateProjectTxs.length > 1 ? 's' : ''}${privateProjectTxs[0].remaining_lease_years ? ` · ${Math.round(privateProjectTxs[0].remaining_lease_years)}y lease` : ''}</div>`;
        privateProjectTxs.slice(0, 10).forEach((tx, i) => {
          const priceColor = i === 0 ? '#a855f7' : 'var(--popup-price-secondary)';
          pinPopupHtml += `
            <div style="padding:4px 0; ${i > 0 ? 'border-top:1px solid var(--popup-border);' : ''}">
              <div style="display:flex; justify-content:space-between; align-items:center;">
                <span style="color:var(--popup-muted); font-size:11px;">${App.formatMonth(tx.month)}</span>
                <span style="font-weight:700; color:${priceColor}; font-size:13px;">$${App.formatNumber(tx.resale_price)}</span>
              </div>
              <div style="display:flex; justify-content:space-between; flex-wrap:wrap; gap:2px; font-size:11px; margin-top:2px;">
                <span>${this.shortType(tx.flat_type)} · ${App.sqmToSqft(tx.floor_area_sqm)}sqft</span>
                <span>$${App.formatNumber(App.psmToPsf(tx.price_per_sqm))}/sqft</span>
              </div>
            </div>`;
        });
      }

      pinPopupHtml += `</div>`;
      postalMarker.bindPopup(pinPopupHtml, { maxHeight: 300 });

      bounds.push([resolvedData.lat, resolvedData.lng]);
    }

    // Fit map to bounds
    if (bounds.length > 0) {
      this.map.fitBounds(bounds, { padding: [30, 30], maxZoom: 16 });
    }

    if (mapLoading) mapLoading.style.display = 'none';

    // MRT lines: the user's last choice, else on for station pages only
    MrtOverlay.restoreIfNeeded(this.map, !!resolvedData?.isMrt);
  },

  /** True when a "BLOCK STREET" key is the block a postal search resolved to ("BLOCK STREET SINGAPORE 123456") */
  isSearchedBlock(addrKey, resolvedData) {
    return !!resolvedData?.address?.toUpperCase().startsWith(`${addrKey} SINGAPORE `);
  },

  highlightAddress(addressKey) {
    this.unhighlight();
    const entry = this.addressMarkers[addressKey];
    if (!entry || !this.map) return;
    const { marker, originalStyle } = entry;
    // Enlarge and brighten
    marker.setStyle({
      radius: originalStyle.radius + 6,
      fillColor: '#fbbf24',
      color: '#fef08a',
      weight: 3,
      opacity: 1,
      fillOpacity: 1,
    });
    marker.bringToFront();
    marker.openPopup();
    this._highlightedMarker = entry;
  },

  unhighlight() {
    if (!this._highlightedMarker) return;
    const { marker, originalStyle } = this._highlightedMarker;
    marker.setStyle(originalStyle);
    marker.closePopup();
    this._highlightedMarker = null;
  },

  shortType(type) {
    const map = {
      'EXECUTIVE CONDOMINIUM': 'EC',
      'STRATA SEMI-DETACHED': 'Strata Semi-D',
      'STRATA DETACHED': 'Strata Detached',
      'STRATA TERRACE': 'Strata Terrace',
      'MULTI-GENERATION': 'Multi-Gen',
      'SEMI-DETACHED': 'Semi-D',
      'CONDOMINIUM': 'Condo/Apt',
      'EXECUTIVE': 'Exec',
      'APARTMENT': 'Condo/Apt',
      '1 ROOM': '1RM',
      '2 ROOM': '2RM',
      '3 ROOM': '3RM',
      '4 ROOM': '4RM',
      '5 ROOM': '5RM',
    };
    return map[type] || type;
  },

  /** Homes are priced against others in the same tier. Freehold has no lease years, and neither has an unknown lease. */
  leaseTierOf(tx) {
    if (tx.is_freehold) return 'freehold';
    return tx.remaining_lease_years == null ? 'unknown' : this.getLeaseTier(tx.remaining_lease_years);
  },

  getLeaseTier(remainingLeaseYears) {
    if (remainingLeaseYears >= 95) return 'fresh';
    if (remainingLeaseYears >= 75) return 'newer';
    return 'older';
  },

  /**
   * 3-color spectrum: Green → Blue → Red based on price-to-median ratio.
   * Green = good value, Blue = fair, Red = premium.
   * Also returns a suggested marker radius (bigger = better deal).
   */
  getValueStyle(pricePerSqm, medianPsm) {
    if (!medianPsm || medianPsm === 0) return { color: '#60a5fa', radius: 7 };
    const ratio = pricePerSqm / medianPsm;

    // Anchor colors as RGB
    const green = [34, 197, 94];   // #22c55e — good value
    const blue  = [96, 165, 250];  // #60a5fa — fair price
    const red   = [239, 68, 68];   // #ef4444 — premium

    let r, g, b;
    if (ratio <= 1.0) {
      // Green → Blue (interpolate from ratio 0.70→1.00)
      const t = Math.max(0, Math.min(1, (ratio - 0.70) / 0.30));
      r = Math.round(green[0] + (blue[0] - green[0]) * t);
      g = Math.round(green[1] + (blue[1] - green[1]) * t);
      b = Math.round(green[2] + (blue[2] - green[2]) * t);
    } else {
      // Blue → Red (interpolate from ratio 1.00→1.30)
      const t = Math.max(0, Math.min(1, (ratio - 1.0) / 0.30));
      r = Math.round(blue[0] + (red[0] - blue[0]) * t);
      g = Math.round(blue[1] + (red[1] - blue[1]) * t);
      b = Math.round(blue[2] + (red[2] - blue[2]) * t);
    }

    // Radius: bigger for good deals, smaller for overpriced
    const clamped = Math.max(0.70, Math.min(1.30, ratio));
    const tNorm = (clamped - 0.70) / 0.60;
    const radius = Math.max(5, Math.min(9, 9 - tNorm * 4));

    return {
      color: `rgb(${r}, ${g}, ${b})`,
      radius: radius,
    };
  },
};

// ============================================================
// Nearest MRT station (popups + mobile transaction cards)
// ============================================================

const MrtNearest = {
  stations: null,
  _loading: null,
  WALK_M_PER_MIN: 80,

  /** Fetch /data/mrt_stations.json once; every caller shares the same promise. */
  load() {
    if (this.stations) return Promise.resolve(this.stations);
    if (!this._loading) {
      if (typeof fetch !== 'function') return Promise.resolve(null);
      this._loading = fetch('/data/mrt_stations.json')
        .then(resp => resp.json())
        .then(stations => {
          // `opens` = announced opening date; the station stays hidden until then
          const today = new Date().toISOString().slice(0, 10);
          this.stations = stations.filter(s => !s.opens || s.opens <= today);
          return this.stations;
        })
        .catch(err => {
          console.warn('Failed to load MRT stations:', err.message);
          this._loading = null; // allow a later retry
          return null;
        });
    }
    return this._loading;
  },

  MRT_LINES: ['NS', 'EW', 'NE', 'CC', 'DT', 'TE', 'CG'],

  /** Searchable stations: at least one MRT line, so LRT-only stops are left out */
  mrtStations(stations = this.stations) {
    return (stations || []).filter(s => s.lines.some(l => this.MRT_LINES.includes(l)));
  },

  /**
   * Pure: nearest station to (lat, lng) by haversine distance.
   * Returns { name, code, codes, distanceM, walkMin } or null when inputs/data are missing.
   * `code` is the station's first code only (e.g. Bishan → "NS17", not "NS17/CC15").
   */
  nearestStation(lat, lng, stations = this.stations) {
    lat = Number(lat);
    lng = Number(lng);
    if (!stations || !stations.length || !isFinite(lat) || !isFinite(lng) || (lat === 0 && lng === 0)) return null;
    const R = 6371000;
    const toRad = d => d * Math.PI / 180;
    let best = null;
    let bestD = Infinity;
    for (const s of stations) {
      const dLat = toRad(s.lat - lat);
      const dLng = toRad(s.lng - lng);
      const a = Math.sin(dLat / 2) ** 2 + Math.cos(toRad(lat)) * Math.cos(toRad(s.lat)) * Math.sin(dLng / 2) ** 2;
      const d = 2 * R * Math.asin(Math.sqrt(a));
      if (d < bestD) { bestD = d; best = s; }
    }
    if (!best) return null;
    return {
      name: best.name,
      code: (best.codes && best.codes[0]) || '',
      codes: best.codes || [],
      distanceM: Math.round(bestD),
      walkMin: Math.max(1, Math.ceil(bestD / this.WALK_M_PER_MIN)),
    };
  },

  /** "450m" (rounded to 10m) below 1km, "1.2km" above. */
  formatDistance(m) {
    return m < 1000 ? `${Math.round(m / 10) * 10}m` : `${(m / 1000).toFixed(1)}km`;
  },

  /** "🚇 450m to Bishan (NS17) · ~6 min walk", or '' when unknown. */
  label(lat, lng) {
    const n = this.nearestStation(lat, lng);
    if (!n) return '';
    return `🚇 ${this.formatDistance(n.distanceM)} to ${n.name}${n.code ? ` (${n.code})` : ''} · ~${n.walkMin} min walk`;
  },

  /**
   * Map-level `popupopen` handler: appends the nearest-MRT line to any popup with
   * known coords (HDB, private, search/BTO pin). Skips MRT station popups and
   * popups already decorated (both carry a data-mrt-* attribute).
   */
  decoratePopup(popup) {
    if (!popup) return;
    const content = popup.getContent();
    if (typeof content !== 'string' || content.includes('data-mrt-')) return;
    if (!this.stations) {
      this.load().then(s => { if (s && popup.isOpen()) this.decoratePopup(popup); });
      return;
    }
    const ll = popup.getLatLng();
    const text = ll ? this.label(ll.lat, ll.lng) : '';
    if (!text) return;
    popup.setContent(content + `<div data-mrt-near style="font-family:Inter,system-ui,sans-serif; font-size:11px; line-height:1.4; color:var(--popup-muted); margin-top:6px; padding-top:6px; border-top:1px solid var(--popup-border);">${text}</div>`);
  },
};

// ============================================================
// MRT Overlay
// ============================================================

const MrtOverlay = {
  stations: null,
  layer: null,
  visible: false,
  userChoice: null, // set by the Show/Hide button; overrides the per-page default

  lineColors: {
    'NS': '#D42E12', 'EW': '#009645', 'NE': '#9016B2',
    'CC': '#FA9E0D', 'DT': '#005EC4', 'TE': '#9D5B25',
    'CG': '#009645',
    'BP': '#7B7B7B', 'SE': '#9C8B7A', 'SW': '#A89B8A', 'PE': '#7BA09C', 'PW': '#7B9C8B',
  },

  lineNames: {
    'NS': 'North-South', 'EW': 'East-West', 'NE': 'North East',
    'CC': 'Circle', 'DT': 'Downtown', 'TE': 'Thomson-East Coast',
    'CG': 'Changi Airport Br', 'BP': 'Bukit Panjang LRT',
    'SE': 'Sengkang LRT East', 'SW': 'Sengkang LRT West', 'PE': 'Punggol LRT East', 'PW': 'Punggol LRT West',
  },

  lineSegments: {
    'NS': [[1, 28]], 'EW': [[1, 33]], 'CG': [[0, 2]],
    'NE': [[1, 18]], 'CC': [[1, 34]],
    'DT': [[1, 37]], 'TE': [[1, 31]],
    'BP': [[1, 13]], 'SE': [[0, 5]], 'SW': [[0, 8]], 'PE': [[0, 7]], 'PW': [[0, 7]],
  },

  loopLines: new Set(['CC', 'SE', 'SW', 'PE', 'PW']),

  async toggle(map) {
    if (!map) return;

    if (!this.stations) {
      this.stations = await MrtNearest.load();
      if (!this.stations) return;
    }

    this.visible = this.userChoice = !this.visible;

    // GA4 Event 7: toggle_mrt
    if (typeof gtag === 'function') gtag('event', 'toggle_mrt', { visible: this.visible });

    if (this.visible) this.addTo(map);
    else this.remove();
    this.updateButton();
  },

  updateButton() {
    const label = document.getElementById('mrt-toggle-label');
    const dot = document.querySelector('#mrt-toggle-btn .w-2\\.5');

    if (this.visible) {
      if (label) label.textContent = 'Hide MRT';
      if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-brand-400';
    } else {
      if (label) label.textContent = 'Show MRT';
      if (dot) dot.className = 'w-2.5 h-2.5 rounded-full bg-green-500';
    }
  },

  restoreIfNeeded(map, byDefault = false) {
    this.stations = this.stations || MrtNearest.stations;
    this.visible = this.userChoice ?? byDefault;
    if (this.visible) this.addTo(map);
    this.updateButton();
  },

  addTo(map) {
    this.remove();
    if (!map || !this.stations) return;

    this.layer = L.layerGroup();

    // Draw MRT line polylines with smooth curves
    for (const [lineCode, segments] of Object.entries(this.lineSegments)) {
      const lineColor = this.lineColors[lineCode];
      const isLoop = this.loopLines.has(lineCode);

      for (const [startNum, endNum] of segments) {
        const lineStations = [];
        for (const station of this.stations) {
          const idx = station.lines.indexOf(lineCode);
          if (idx === -1) continue;
          const num = parseInt(station.codes[idx].replace(/^[A-Z]+/, ''), 10);
          if (isNaN(num) || num < startNum || num > endNum) continue;
          lineStations.push({ ...station, sortKey: num });
        }
        lineStations.sort((a, b) => a.sortKey - b.sortKey);

        if (lineStations.length >= 2) {
          let latlngs = lineStations.map(s => [s.lat, s.lng]);
          // The Circle Line closes at Promenade (CC4); LRT loops close at their first stop
          if (isLoop) latlngs.push(latlngs[lineCode === 'CC' ? 3 : 0]);
          const smooth = this.catmullRomSpline(latlngs, 12);
          const isLrt = ['BP', 'SE', 'SW', 'PE', 'PW'].includes(lineCode);
          this.layer.addLayer(L.polyline(smooth, {
            color: lineColor, weight: isLrt ? 2.5 : 4, opacity: isLrt ? 0.6 : 0.7,
            interactive: false, // sales markers under a line stay clickable
            lineJoin: 'round', lineCap: 'round', smoothFactor: 1,
            dashArray: isLrt ? '6 4' : null,
          }));
        }
      }
    }

    // Draw station markers
    for (const station of this.stations) {
      const color = this.lineColors[station.lines[0]] || '#7B7B7B';

      const marker = L.circleMarker([station.lat, station.lng], {
        radius: 4, fillColor: '#ffffff', color: color,
        weight: 2.5, opacity: 1, fillOpacity: 1,
      });

      const badges = station.lines.map(l => {
        const c = this.lineColors[l] || '#7B7B7B';
        return `<span style="display:inline-block;background:${c};color:#fff;padding:1px 6px;border-radius:3px;font-size:10px;font-weight:600;margin-right:3px;">${l}</span>`;
      }).join('');

      marker.bindPopup(`
        <div data-mrt-station style="font-family:Inter,system-ui,sans-serif;font-size:12px;line-height:1.5;min-width:160px;">
          <div style="font-weight:700;font-size:13px;margin-bottom:4px;">🚇 ${station.name}</div>
          <div style="margin-bottom:6px;">${badges}</div>
          <div style="color:var(--popup-muted);font-size:11px;">Station codes: ${station.codes.join(' / ')}</div>
        </div>
      `);

      marker.bindTooltip(station.name, {
        permanent: false, direction: 'top', offset: [0, -6], className: 'mrt-tooltip',
      });

      this.layer.addLayer(marker);
    }

    this.layer.addTo(map);
  },

  remove() {
    if (this.layer) {
      this.layer.remove();
      this.layer = null;
    }
  },

  catmullRomSpline(points, segments = 16) {
    if (points.length < 2) return points;
    if (points.length === 2) return points;
    const result = [];
    for (let i = 0; i < points.length - 1; i++) {
      const p0 = points[Math.max(i - 1, 0)];
      const p1 = points[i];
      const p2 = points[i + 1];
      const p3 = points[Math.min(i + 2, points.length - 1)];
      for (let t = 0; t < segments; t++) {
        const tt = t / segments, tt2 = tt * tt, tt3 = tt2 * tt;
        const lat = 0.5 * ((2*p1[0])+(-p0[0]+p2[0])*tt+(2*p0[0]-5*p1[0]+4*p2[0]-p3[0])*tt2+(-p0[0]+3*p1[0]-3*p2[0]+p3[0])*tt3);
        const lng = 0.5 * ((2*p1[1])+(-p0[1]+p2[1])*tt+(2*p0[1]-5*p1[1]+4*p2[1]-p3[1])*tt2+(-p0[1]+3*p1[1]-3*p2[1]+p3[1])*tt3);
        result.push([lat, lng]);
      }
    }
    result.push(points[points.length - 1]);
    return result;
  },
};