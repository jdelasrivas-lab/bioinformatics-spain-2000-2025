/**
 * Bioinformatics in Spain — Research Explorer.
 *
 * Browser-only application, loaded as a deferred classic script.
 *
 * Responsibilities
 * - Load the supplied publication corpus and optional bibliographic metadata.
 * - Search, filter and render the original UMAP coordinates and clustering
 *   assignments without recomputing the scientific analysis.
 * - Maintain browser-local topic reviews and generate downloadable exports.
 * - Present the supplied clustering evaluation and methodological provenance.
 *
 * Integration contracts
 * - index.html defines stable element IDs and ARIA controls.
 * - styles.css and publication-table.css own appearance and interaction states.
 * - Preserve publication identifiers, review storage keys, corpus fingerprints
 *   and export field names so existing data and reviews remain compatible.
 * - The corpus is read-only. Derived records, selections and reviews are
 *   maintained separately from the supplied research data.
 */
(async () => {
  'use strict';

  // 1. Application configuration and shared utilities.
  const DEFAULT_SOLUTION = 'leiden_r0.5';
  const PAGE_SIZE = 50;
  const SEARCH_DEBOUNCE_MS = 120;
  const TOAST_DURATION_MS = 4500;
  const DOWNLOAD_URL_LIFETIME_MS = 1500;
  const REVIEW_NAME_LIMIT = 250;
  const REVIEW_NOTES_LIMIT = 10000;
  const MAX_REVIEW_FILE_BYTES = 2 * 1024 * 1024;
  const REVIEW_FORMAT = 'biomedbert-topic-reviews';
  const REVIEW_VERSION = 1;

  /** Look up the stable element IDs shared with index.html. */
  const $ = id => document.getElementById(id);

  /** Escape text before inserting corpus or review values into HTML and SVG. */
  const escapeHTML = value => String(value ?? '').replace(/[&<>"']/g, char =>
    ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[char]));

  const formatNumber = value => Number(value).toLocaleString('en-GB');
  const pubmedURL = pmid => `https://pubmed.ncbi.nlm.nih.gov/${encodeURIComponent(pmid)}/`;

  // 2. Dataset loading, derived records and application state.

  /**
   * Load the external corpus relative to the HTML document, including on GitHub Pages.
   * Fail before event registration if essential records or provenance are missing.
   * @returns {Promise<object>} Parsed research data; source arrays remain untouched.
   */
  async function loadCorpus() {
    const response = await fetch('./data/corpus.json');
    if (!response.ok) {
      throw new Error(`Unable to load the research dataset (HTTP ${response.status}).`);
    }

    const data = await response.json();
    if (!Array.isArray(data?.docs) || !data.docs.length
        || !data.solutions?.[DEFAULT_SOLUTION]
        || !data.provenance?.coordinate_sha256) {
      throw new Error('Missing required corpus data or coordinate fingerprint.');
    }
    return data;
  }

  function showError(message, error) {
    $('appError').textContent = message;
    $('appError').hidden = false;
    if (error) console.error(error);
  }

  let corpus;
  try {
    corpus = await loadCorpus();
  } catch (error) {
    showError('The research dataset could not be loaded. Check that data/corpus.json is available and open the site through a web server.', error);
    return;
  }

  // Persistent review keys retain compatibility with the supplied viewer.
  const corpusFingerprint = corpus.provenance.coordinate_sha256;
  const reviewStorageKey = 'topic-review:' + corpusFingerprint + ':topic-review:hierarchy-leiden05:v1';
  const state = {
    solution: DEFAULT_SOLUTION, group: '', subgroup: '', page: 0, scope: 'global',
    mapMode: 'parents', labelMode: 'names_counts', selectedPMID: null
  };
  // Normalize user queries and bibliographic metadata consistently.
  const normalizeSearch = value => String(value ?? '')
    .normalize('NFD').replace(/\p{M}/gu, '')
    .toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

  // Metadata is optional: keep title and PMID searches available when it
  // cannot be loaded. Associations are made by PMID, not array position.

  let publicationMetadata = {};
  try {
    const response = await fetch('./data/publication_metadata.json');
    if (!response.ok) throw new Error('HTTP ' + response.status);
    publicationMetadata = await response.json();
    if (!publicationMetadata || typeof publicationMetadata !== 'object'
        || Array.isArray(publicationMetadata)) {
      throw new Error('Invalid publication metadata.');
    }
  } catch (error) {
    publicationMetadata = {};
    showError('Publication metadata could not be loaded. Title and PMID search remain available.', error);
  }

  const docs = corpus.docs.map((record, i) => {
    const meta = publicationMetadata[String(record.PMID)] || {};
    const Authors = Array.isArray(meta.Authors) ? meta.Authors : [];
    const Affiliations = Array.isArray(meta.Affiliations) ? meta.Affiliations : [];
    return {
      ...record, Authors, Affiliations, i, x: +record.UMAP1, y: +record.UMAP2
    };
  });
  const byPMID = new Map(docs.map(record => [String(record.PMID), record]));
  const leafIDs = [...Object.keys(corpus.names.subtopic_names),
    ...Object.keys(corpus.names.parent_names).filter(id => !corpus.names.selected_k[id])];
  // 3. Categorical colours and interpretation of the supplied hierarchy.

  const PARENT_COLORS = [
    '#332288', '#117733', '#DDCC77', '#CC79A7', '#D55E00'
  ];

  const OTHER_COLORS = [
    '#332288', '#117733', '#DDCC77', '#CC79A7', '#D55E00',
    '#56B4E9', '#303030', '#9C7815', '#003E68', '#66C2A5',
    '#F5C45A', '#73385B', '#903C16', '#328FC9', '#005A42',
    '#986500', '#A95387', '#E7AF98', '#6E9AB8', '#30765E',
    '#BD892E', '#A9A9A9', '#895DA3', '#C18D72', '#255995',
    '#B3CDE3', '#859758', '#747A83', '#DEBCD0', '#6F5244'
  ];

  const SUBTOPIC_COLORS = {
    '1.1': '#211B62', '1.2': '#332288', '1.3': '#5963AE',
    '1.4': '#738FC8', '1.5': '#98B0DF',
    '2.1': '#004C2E', '2.2': '#117733', '2.3': '#44AA99',
    '2.4': '#82C8A0',
    '3.1': '#9C7815', '3.2': '#C2AA46', '3.3': '#DDCC77',
    '4.1': '#8A4A73', '4.2': '#CC79A7', '4.3': '#E1A6C5'
  };
  const LEAF_COLORS = leafIDs.map(id =>
    SUBTOPIC_COLORS[id] || PARENT_COLORS[Number(String(id).split('.')[0]) - 1] || '#697B88'
  );

  // English display notes; original research annotations remain in the dataset.
  const interpretationNotes = {
    '1': 'Proposed K = 5. Within 2,400 articles, this separates sequencing methods, software, biomolecular prediction and networks, statistics and information extraction, and databases and annotation. Mean ARI: 0.938. K = 2 has a higher silhouette; K = 3–4 is slightly more stable, but produces broader methodological themes. Five subgroups provide interpretable detail, rather than a demonstrated numerical optimum. Exceptions and shared applications occur in every subgroup.',
    '2': 'Proposed K = 4. This separates molecular modelling, organismal omics, regulation and function, and evolutionary genomics. Mean ARI: 0.987. K = 2 has a higher silhouette but combines distinct topics. Subtopic 2.2 includes plants, microbes and other organisms; it does not represent all plant or environmental bioinformatics in the corpus. Examples such as ancient DNA illustrate imperfect boundaries.',
    '3': 'Proposed K = 3. This distinguishes clinical genetics, omics signatures and cellular disease mechanisms. Mean ARI: 0.992. K = 2 has a higher silhouette but does not separate clinical genetics as clearly. The second subtopic also includes physiology and development; the third is enriched for oncology but is not exclusively about cancer. These are dominant approaches, not mutually exclusive disease categories.',
    '4': 'Proposed K = 3. This distinguishes neural and cellular dynamics; biomedical prediction, modelling and imaging; and systems and metabolic models. Mean ARI: 0.981. K = 2 has a higher silhouette but mixes different applications; K = 4–6 is less stable. Random examples show overlap, especially between cellular dynamics and other simulations.',
    '5': 'Retained without thematic subdivision. This includes reviews, perspectives, infrastructure, training and translation. Although K = 2 is perfectly reproducible across seeds and has the highest local silhouette, the examples do not define two clear scientific branches. Grouping may reflect article style or type. Do not treat every record as a review without checking publication types. Expert review is still needed.'
  };

  // 4. Review persistence, topic names and selection controls.

  const nameKey = (group, sub = '') => sub ? 'sub:' + sub : `parent:${state.solution}:${group}`;

  /**
   * Accept only review identifiers that belong to the supplied hierarchy or solution.
   */
  function validReviewKey(key) {
    if (key.startsWith('sub:')) return Object.hasOwn(corpus.names.subtopic_names, key.slice(4));
    if (!key.startsWith('parent:')) return false;
    const [, solution, group] = key.split(':');
    return !!corpus.solutions[solution] && corpus.solutions[solution].labels.some(label => String(label) === group);
  }

  /**
   * Normalize review entries and enforce the same text limits as the editor.
   * Invalid entries are ignored when loading optional local state.
   */
  function cleanReviews(input) {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return {};
    const output = {};
    for (const [key, value] of Object.entries(input)) {
      if (!validReviewKey(key) || typeof value?.name !== 'string' || !value.name.trim()) continue;
      output[key] = { name: value.name.trim().slice(0, REVIEW_NAME_LIMIT), notes: String(value.notes ?? '').slice(0, REVIEW_NOTES_LIMIT) };
    }
    return output;
  }

  /**
   * Merge optional bootstrap reviews with browser edits; browser entries take precedence.
   */
  function loadReviews() {
    let initial = {};
    try {
      initial = cleanReviews(JSON.parse($('initial-review').textContent || '{}'));
    } catch {
      // Initial review JSON is optional; malformed data must not block the explorer.
    }

    try {
      const stored = cleanReviews(JSON.parse(localStorage.getItem(reviewStorageKey) || '{}'));
      return { ...initial, ...stored };
    } catch {
      // Storage restrictions must not discard valid bootstrap reviews.
      return initial;
    }
  }

  let reviews = loadReviews();

  const proposedName = (group, sub = '') => sub
    ? corpus.names.subtopic_names[sub] || `Subtopic ${sub}`
    : state.solution === DEFAULT_SOLUTION ? corpus.names.parent_names[group]
      : corpus.names.solution_names?.[state.solution]?.[group] || `Group ${group}`;
  const displayName = (group, sub = '') => reviews[nameKey(group, sub)]?.name || proposedName(group, sub);
  const currentKey = () => state.group ? nameKey(state.group, state.subgroup) : null;
  const groupIDs = () => [...new Set(corpus.solutions[state.solution].labels)].sort((a, b) => a - b).map(String);
  const isLeafView = () => state.solution === DEFAULT_SOLUTION && state.mapMode === 'subgroups';
  const categoryID = record => isLeafView()
    ? String(record.subtopic_id || record.parent_group)
    : recordGroup(record);

  function solutionName(key) {
    if (key.startsWith('leiden_')) return 'Leiden · resolution ' + key.split('_r')[1];
    if (key.startsWith('kmeans_')) return 'K-means · K = ' + key.split('_k')[1];
    const match = key.match(/^pca(\d+)_k(\d+)$/);
    return match ? `PCA ${match[1]} + K-means · K = ${match[2]}` : key;
  }

  /**
   * Build select options with textContent so labels are never interpreted as markup.
   */
  function setOptions(element, options, value) {
    element.replaceChildren(...options.map(([key, text]) => {
      const option = document.createElement('option');
      option.value = key;
      option.textContent = text;
      return option;
    }));
    element.value = value;
  }

  function refreshGroups() {
    setOptions($('group'), [['', 'All research groups'], ...groupIDs().map(id => [id, `${id} · ${displayName(id)}`])], state.group);
    refreshSubgroups();
  }

  function refreshSubgroups() {
    const enabled = state.solution === DEFAULT_SOLUTION && !!corpus.names.selected_k[state.group];
    if (!enabled) state.subgroup = '';
    const items = enabled ? Object.keys(corpus.names.subtopic_names)
      .filter(id => id.startsWith(state.group + '.')).map(id => [id, `${id} · ${displayName(state.group, id)}`]) : [];
    setOptions($('subgroup'), [['', enabled ? 'All subtopics' : 'Select a Leiden parent group'], ...items], state.subgroup);
    $('subgroup').disabled = !enabled;
  }

  let visibleDocs = [], visibleDocIndices = new Set(), searchTimer, toastTimer;

  function notify(message) {
    clearTimeout(toastTimer);
    $('toast').textContent = message;
    $('toast').hidden = false;
    toastTimer = setTimeout(() => { $('toast').hidden = true; }, TOAST_DURATION_MS);
  }

  function saveReviews(message = 'Changes saved in this browser.') {
    let saved = true;
    try { localStorage.setItem(reviewStorageKey, JSON.stringify(reviews)); } catch { saved = false; }
    $('saveStatus').textContent = saved ? message : 'Saved for this session only. Export a copy to keep your changes.';
    notify($('saveStatus').textContent);
  }

  function recordGroup(record) {
    return String(corpus.solutions[state.solution].labels[record.i]);
  }

  function recordSubtopic(record) {
    return state.solution === DEFAULT_SOLUTION ? record.subtopic_id : '';
  }

  // 5. Publication search and filtering.
  // Search uses normalized whole words and author signatures. It is not
  // author-identity disambiguation: identical signatures can denote different people.
  const searchWords = value => normalizeSearch(value).split(' ').filter(Boolean);
  const authorIndex = new Map();

  /**
   * Index a bibliographic name once, retaining its original signature for display.
   * Recognise surname/initial forms and conservative full-name aliases.
   */
  function indexAuthor(value) {
    const raw = String(value).trim();
    if (authorIndex.has(raw)) return authorIndex.get(raw);
    const normalized = normalizeSearch(raw);
    const parts = raw.normalize('NFD').replace(/\p{M}/gu, '')
      .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(/\s+/).filter(Boolean);
    const givenInitials = [];
    // PubMed abbreviated author signatures normally place initials at the end.
    while (parts.length > 1 && /^[A-Z]{1,5}$/.test(parts[parts.length - 1])) {
      givenInitials.unshift(parts.pop());
    }
    let surname = '', initials = '';
    if (givenInitials.length) {
      surname = normalizeSearch(parts.join(' '));
      initials = givenInitials.join('').toLowerCase();
    } else if (raw.includes(',')) {
      const [family, ...given] = raw.split(',');
      surname = normalizeSearch(family);
      initials = searchWords(given.join(' ')).map(word => word[0]).join('');
    } else if (parts.length >= 2) {
      // Full first-name-first signatures: form a conservative last-name alias.
      surname = normalizeSearch(parts[parts.length - 1]);
      initials = searchWords(parts.slice(0, -1).join(' ')).map(word => word[0]).join('');
    }
    const entry = { raw, normalized, surname, initials, words: new Set(searchWords(raw)) };
    authorIndex.set(raw, entry);
    return entry;
  }

  /** Match an entire author signature or its exact surname and initials. */

  function matchesAuthor(entry, query, tokens) {
    if (!query) return false;
    if (query === entry.normalized) return true;
    if (tokens.length === 1) return entry.words.has(tokens[0]);
    if (entry.surname && query === entry.surname) return true;
    if (!entry.surname || !entry.initials) return false;

    const surname = entry.surname;
    // Accept either surname-first or given-name-first, with exact surname words.
    let given = '';
    if (query.startsWith(surname + ' ')) given = query.slice(surname.length + 1);
    else if (query.endsWith(' ' + surname)) given = query.slice(0, -(surname.length + 1));
    else return false;
    const words = given.split(' ').filter(Boolean);
    if (!words.length) return false;

    // Exact initials (AM, A M) or initials obtained from the full given names.
    // Do not automatically equate a shorter signature (Rojas A) with Rojas AM.
    if (words.every(word => word.length <= 2)) {
      return words.join('') === entry.initials;
    }
    return words.join('') === entry.initials
      || words.map(word => word[0]).join('') === entry.initials;
  }

  // Build per-publication token sets once; avoid re-normalizing every field
  // on each debounced search event.

  const publicationSearchIndex = docs.map(record => {
    const authors = (record.Authors || []).map(indexAuthor);
    return {
      authors,
      fields: {
        Title: new Set(searchWords(record.Title)),
        PMID: new Set(searchWords(record.PMID)),
        Authors: new Set(authors.flatMap(author => [...author.words])),
        Affiliations: new Set((record.Affiliations || []).flatMap(searchWords))
      }
    };
  });

  let activePublicationSearch = null;
  let publicationMatches = new Map();

  /**
   * Resolve the query mode and matching author signatures once per input.
   * Supported scopes: author(s), title, affiliation, city, institution and PMID.
   * Unprefixed multi-word queries prefer recognised author signatures.
   */
  function preparePublicationSearch(value) {
    const raw = String(value || '').trim();
    if (activePublicationSearch?.raw === raw) return activePublicationSearch;
    const prefix = raw.match(/^(author|authors|title|affiliation|city|institution|pmid)\s*:\s*(.*)$/i);
    const requested = prefix ? prefix[1].toLowerCase() : 'auto';
    const query = normalizeSearch(prefix ? prefix[2] : raw);
    const tokens = query ? query.split(' ') : [];
    let mode = requested;
    const authorNames = new Set();

    if (!raw) mode = 'none';
    else if (mode === 'pmid' || (mode === 'auto' && /^\d+$/.test(query) && byPMID.has(query))) {
      mode = 'pmid';
    } else if (mode === 'author' || mode === 'authors' || (mode === 'auto' && tokens.length >= 2)) {
      for (const entry of authorIndex.values()) {
        if (matchesAuthor(entry, query, tokens)) authorNames.add(entry.raw);
      }
      // A recognisable multi-word author signature is searched within a single
      // author, not across unrelated names, article titles and affiliations.
      if (mode !== 'auto' || authorNames.size) mode = 'author';
    }

    if (['city', 'institution'].includes(mode)) mode = 'affiliation';
    return {raw, query, tokens, mode, authorNames};
  }

  /**
   * Evaluate a publication against a prepared query. Return matching author
   * signatures and field names, or null when the publication does not match.
   * These details are shared by the table and CSV export.
   */
  function publicationMatch(record, plan) {
    if (plan.mode === 'none') return {authors: [], fields: []};
    if (!plan.tokens.length) return null;
    const index = publicationSearchIndex[record.i];

    if (plan.mode === 'pmid') {
      return String(record.PMID) === plan.query ? {authors: [], fields: ['PMID']} : null;
    }
    if (plan.mode === 'author') {
      const authors = index.authors.filter(entry => plan.authorNames.has(entry.raw)).map(entry => entry.raw);
      return authors.length ? {authors: [...new Set(authors)], fields: ['Authors']} : null;
    }
    const fieldNames = plan.mode === 'title' ? ['Title']
      : plan.mode === 'affiliation' ? ['Affiliations']
      : ['Title', 'PMID', 'Authors', 'Affiliations'];

    // Whole normalised tokens prevent e.g. "ana" matching "analysis".
    if (!plan.tokens.every(token => fieldNames.some(field => index.fields[field].has(token)))) return null;
    const fields = fieldNames.filter(field => plan.tokens.some(token => index.fields[field].has(token)));
    const authors = fields.includes('Authors')
      ? index.authors.filter(entry => plan.tokens.some(token => entry.words.has(token))).map(entry => entry.raw)
      : [];
    return {authors: [...new Set(authors)], fields};
  }

  /**
   * Derive the filtered, sorted publication list and clamp pagination.
   * Original corpus records, coordinates and clustering labels are unchanged.
   */
  function filterDocs() {
    activePublicationSearch = preparePublicationSearch($('search').value);
    publicationMatches = new Map();
    const year = $('year').value;
    visibleDocs = docs.filter(record => {
      if ((state.group && recordGroup(record) !== state.group)
          || (state.subgroup && record.subtopic_id !== state.subgroup)
          || (year && String(record.Year) !== year)) return false;
      const match = publicationMatch(record, activePublicationSearch);
      if (!match) return false;
      if (activePublicationSearch.mode !== 'none') publicationMatches.set(record.i, match);
      return true;
    });
    const sort = $('sort').value;
    if (sort === 'newest') visibleDocs.sort((a, b) => +b.Year - +a.Year || a.i - b.i);
    if (sort === 'oldest') visibleDocs.sort((a, b) => +a.Year - +b.Year || a.i - b.i);
    if (sort === 'title') visibleDocs.sort((a, b) => a.Title.localeCompare(b.Title, 'en'));
    visibleDocIndices = new Set(visibleDocs.map(record => record.i));
    state.page = Math.min(state.page, Math.max(0, Math.ceil(visibleDocs.length / PAGE_SIZE) - 1));
  }

  // 6. Research group inspector.

  /**
   * Keep the inspector, review fields and descriptors aligned with the active selection.
   */
  function syncEditor() {
    const key = currentKey();
    for (const id of ['nameEdit', 'notesEdit', 'applyName', 'restoreName']) $(id).disabled = !key;
    $('nameEdit').value = key ? (reviews[key]?.name || proposedName(state.group, state.subgroup)) : '';
    $('notesEdit').value = key ? (reviews[key]?.notes || '') : '';
    $('groupTitle').textContent = key ? `${state.subgroup || state.group} · ${displayName(state.group, state.subgroup)}` : 'A closer look at the research';
    $('selectionCount').textContent = `${formatNumber(visibleDocs.length)} of ${formatNumber(docs.length)} mapped articles`;
    $('inspectorHelp').hidden = !!key;
    $('termNote').hidden = !key;
    const terms = state.subgroup
      ? (corpus.subtopics.find(row => row.subtopic_id === state.subgroup)?.terms || '').split('; ')
      : corpus.solutions[state.solution].terms[state.group] || [];
    $('terms').innerHTML = key ? terms.filter(Boolean).slice(0, 14).map(term => `<span class="chip">${escapeHTML(term)}</span>`).join('') : '';
    const note = state.solution === DEFAULT_SOLUTION ? interpretationNotes[state.group] : '';
    $('interpretationDetails').hidden = !note;
    $('groupNote').textContent = note || '';
  }

  // 7. UMAP projection, canvas rendering and interaction.
  // Reuse an offscreen point layer until geometry or filtering changes.
  const canvas = $('map'), mapContext = canvas.getContext('2d');
  if (!mapContext) {
    showError('Your browser cannot display the map canvas. Try a current browser.');
    return;
  }
  let canvasWidth = 600, canvasHeight = 475, zoom = 1, panX = 0, panY = 0;
  let positions = [], labelBoxes = [], drag = null, draggedDistance = 0, drawQueued = false;
  let layerKey = '', cachedLayer = null;
  const minX = Math.min(...docs.map(record => record.x)), maxX = Math.max(...docs.map(record => record.x));
  const minY = Math.min(...docs.map(record => record.y)), maxY = Math.max(...docs.map(record => record.y));
  const anchorCache = new Map();

  function categoryInfo(key) {
    const local = isLeafView() && key.includes('.');
    const group = local ? key.split('.')[0] : key;
    const colors = isLeafView() ? LEAF_COLORS : state.solution === DEFAULT_SOLUTION ? PARENT_COLORS : OTHER_COLORS;
    const index = isLeafView() ? leafIDs.indexOf(key) : Number(group) - 1;
    return { key, group, sub: local ? key : '', name: displayName(group, local ? key : ''), color: colors[(index + colors.length) % colors.length] };
  }

  /**
   * Project supplied UMAP coordinates into canvas CSS pixels.
   * This is a display transform only; it does not recompute embeddings or clusters.
   * @param {{x: number, y: number}} record Original coordinates or a label anchor.
   * @returns {[number, number]} Canvas position after zoom and pan.
   */
  function point(record) {
    const scale = Math.min((canvasWidth - 62) / (maxX - minX), (canvasHeight - 62) / (maxY - minY));
    return [(record.x - (minX + maxX) / 2) * scale * zoom + canvasWidth / 2 + panX,
      ((minY + maxY) / 2 - record.y) * scale * zoom + canvasHeight / 2 + panY];
  }

  /**
   * Size the backing canvas for the display pixel ratio and invalidate its cached layer.
   */
  function resize() {
    const rect = canvas.getBoundingClientRect();
    canvasWidth = Math.max(1, rect.width); canvasHeight = Math.max(1, rect.height);
    const dpr = Math.min(window.devicePixelRatio || 1, 3);
    canvas.width = Math.round(canvasWidth * dpr);
    canvas.height = Math.round(canvasHeight * dpr);
    mapContext.setTransform(dpr, 0, 0, dpr, 0, 0);
    layerKey = '';
    requestDraw();
  }

  /**
   * Cache one label anchor per displayed category.
   * Use the article nearest the category mean, not an empty centroid position.
   */
  function anchors() {
    const key = state.solution + ':' + (isLeafView() ? 'leaves' : 'parents');
    if (anchorCache.has(key)) return anchorCache.get(key);
    const buckets = new Map();
    for (const record of docs) {
      const id = categoryID(record);
      if (!buckets.has(id)) buckets.set(id, []);
      buckets.get(id).push(record);
    }
    const result = [];
    for (const [id, records] of buckets) {
      const x = records.reduce((sum, record) => sum + record.x, 0) / records.length;
      const y = records.reduce((sum, record) => sum + record.y, 0) / records.length;
      const closest = records.reduce((best, record) =>
        (record.x - x) ** 2 + (record.y - y) ** 2 < (best.x - x) ** 2 + (best.y - y) ** 2 ? record : best);
      result.push({ key: id, x: closest.x, y: closest.y, count: records.length });
    }
    result.sort((a, b) => b.count - a.count);
    anchorCache.set(key, result);
    return result;
  }

  function overlap(a, b) {
    return Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x))
      * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
  }

  /**
   * Place labels near their anchors while penalizing overlap with already placed labels.
   */
  function drawLabels() {
    labelBoxes = [];
    if (state.labelMode === 'hidden') return;
    if (canvasWidth < 45 || canvasHeight < 75) return;

    const activeCounts = new Map();
    for (const record of visibleDocs) {
      const key = categoryID(record);
      activeCounts.set(key, (activeCounts.get(key) || 0) + 1);
    }
    const totalCounts = new Map();
    for (const record of docs) {
      const key = categoryID(record);
      totalCounts.set(key, (totalCounts.get(key) || 0) + 1);
    }

    const compact = isLeafView() || activeCounts.size > 8;
    const availableWidth = Math.max(24, canvasWidth - 30);
    const maxWidth = Math.min(availableWidth - 8,
      compact ? Math.min(205, canvasWidth * 0.40) : Math.min(265, canvasWidth * 0.49));
    const lineHeight = compact ? 13 : 14;
    mapContext.save();
    mapContext.font = compact ? '600 10px system-ui' : '650 11px system-ui';
    mapContext.textAlign = 'left';
    mapContext.textBaseline = 'top';

    // Use up to two balanced lines and keep the count attached to the title.
    function inlineLines(title, count) {
      const words = title.trim().split(/\s+/);
      const last = words.pop() || '';
      const segments = [...words, (last + ' ' + count).trim()];
      const full = segments.join(' ');
      if (segments.length < 2 || mapContext.measureText(full).width <= maxWidth) {
        return [full];
      }
      let best = [full], score = Infinity;
      for (let i = 1; i < segments.length; i++) {
        const first = segments.slice(0, i).join(' ');
        const second = segments.slice(i).join(' ');
        const firstWidth = mapContext.measureText(first).width;
        const secondWidth = mapContext.measureText(second).width;
        const cost = Math.max(firstWidth, secondWidth) + Math.abs(firstWidth - secondWidth) * 0.12;
        if (cost < score) { score = cost; best = [first, second]; }
      }
      return best;
    }

    // Approximate point density to favour less crowded label locations.
    const cell = 20;
    const density = new Map();
    for (const item of positions) {
      const key = Math.floor(item.x / cell) + ':' + Math.floor(item.y / cell);
      density.set(key, (density.get(key) || 0) + 1);
    }
    function crowded(x, y, w, h) {
      let count = 0;
      for (let cx = Math.floor(x / cell); cx <= Math.floor((x + w) / cell); cx++) {
        for (let cy = Math.floor(y / cell); cy <= Math.floor((y + h) / cell); cy++) {
          count += density.get(cx + ':' + cy) || 0;
        }
      }
      return count;
    }

    for (const anchor of anchors()) {
      const shown = activeCounts.get(anchor.key) || 0;
      if (!shown) continue;
      const [px, py] = point(anchor);
      if (px < 0 || py < 0 || px > canvasWidth || py > canvasHeight) continue;
      const meta = categoryInfo(anchor.key);
      const total = totalCounts.get(anchor.key) || shown;
      const count = shown === total
        ? `(${formatNumber(total)} ${total === 1 ? 'article' : 'articles'})`
        : `(${formatNumber(shown)}/${formatNumber(total)} articles)`;
      const title = state.labelMode === 'counts' ? ''
        : state.labelMode === 'ids' ? anchor.key : `${anchor.key}. ${meta.name}`;
      const showCount = state.labelMode === 'names_counts' || state.labelMode === 'counts';
      const lines = inlineLines(title, showCount ? count : '');
      const w = Math.min(availableWidth, Math.max(...lines.map(line => mapContext.measureText(line).width)) + 12);
      const h = lines.length * lineHeight + 10;
      let best = null, score = Infinity;
      for (let radius = 0; radius <= 240; radius += 24) {
        const steps = radius ? 12 : 1;
        for (let j = 0; j < steps; j++) {
          const angle = j / steps * Math.PI * 2;
          const x = Math.max(16, Math.min(canvasWidth - w - 10, px - w / 2 + Math.cos(angle) * radius));
          const y = Math.max(30, Math.min(canvasHeight - h - 26, py - h / 2 + Math.sin(angle) * radius));
          const box = {x, y, w, h, key: anchor.key, px, py, meta, lines};
          const occupied = labelBoxes.reduce((sum, previous) =>
            sum + overlap({x: x - 4, y: y - 4, w: w + 8, h: h + 8}, previous), 0);
          const distance = (x + w / 2 - px) ** 2 + (y + h / 2 - py) ** 2;
          const cost = occupied * 1200 + distance + crowded(x, y, w, h) * 18;
          if (cost < score) { score = cost; best = box; }
        }
      }
      if (best) labelBoxes.push(best);
    }

    // A subtle connector only when the label is displaced from its anchor.
    for (const box of labelBoxes) {
      const ex = Math.max(box.x, Math.min(box.x + box.w, box.px));
      const ey = Math.max(box.y, Math.min(box.y + box.h, box.py));
      if (Math.hypot(ex - box.px, ey - box.py) < 8) continue;
      mapContext.strokeStyle = box.meta.color;
      mapContext.lineWidth = 0.8;
      mapContext.globalAlpha = 0.38;
      mapContext.beginPath();
      mapContext.moveTo(box.px, box.py);
      mapContext.lineTo(ex, ey);
      mapContext.stroke();
    }

    // Soft, tinted cards keep the points visible beneath the labels.
    for (const box of labelBoxes) {
      mapContext.beginPath();
      if (typeof mapContext.roundRect === 'function') {
        mapContext.roundRect(box.x, box.y, box.w, box.h, 5);
      } else {
        mapContext.rect(box.x, box.y, box.w, box.h);
      }
      mapContext.globalAlpha = 0.82;
      mapContext.fillStyle = '#ffffff';
      mapContext.fill();
      mapContext.globalAlpha = 0.12;
      mapContext.fillStyle = box.meta.color;
      mapContext.fill();

      mapContext.globalAlpha = 1;
      mapContext.fillStyle = '#111111';
      box.lines.forEach((line, i) => {
        mapContext.fillText(line, box.x + 6, box.y + 5 + i * lineHeight, box.w - 12);
      });
    }
    mapContext.restore();
  }

  /**
   * Reuse the article layer until geometry or filtering changes; draw selection and labels above it.
   */
  function draw() {
    mapContext.clearRect(0, 0, canvasWidth, canvasHeight);
    mapContext.fillStyle = '#ffffff';
    mapContext.fillRect(0, 0, canvasWidth, canvasHeight);
    // Rebuild only when view geometry or filtering changes.
    const key = [canvasWidth, canvasHeight, zoom, panX, panY, state.solution, state.mapMode, state.group,
      state.subgroup, $('search').value, $('year').value].join('|');
    if (key !== layerKey) {
      cachedLayer = document.createElement('canvas');
      cachedLayer.width = canvas.width; cachedLayer.height = canvas.height;
      const layer = cachedLayer.getContext('2d');
      layer.setTransform(canvas.width / canvasWidth, 0, 0, canvas.height / canvasHeight, 0, 0);
      positions = [];
      for (const foreground of [false, true]) {
        for (const record of docs) {
          const show = visibleDocIndices.has(record.i);
          if (show !== foreground) continue;
          const [x, y] = point(record);
          if (x < 0 || x > canvasWidth || y < 0 || y > canvasHeight) continue;
          layer.fillStyle = show ? categoryInfo(categoryID(record)).color : '#C7CDD1';
          layer.globalAlpha = show ? 0.9 : 0.25;
          layer.beginPath(); layer.arc(x, y, show ? (state.group ? 2.5 : 2.0) : 1.4, 0, Math.PI * 2); layer.fill();
          if (show) positions.push({ record, x, y });
        }
      }
      layerKey = key;
    }
    mapContext.drawImage(cachedLayer, 0, 0, canvasWidth, canvasHeight);
    mapContext.fillStyle = '#677c72';
    mapContext.font = '10px system-ui';
    mapContext.fillText('UMAP 1', canvasWidth - 63, canvasHeight - 12);
    mapContext.save();
    mapContext.translate(13, 73);
    mapContext.rotate(-Math.PI / 2);
    mapContext.fillText('UMAP 2', 0, 0);
    mapContext.restore();
    mapContext.fillText(`${formatNumber(visibleDocs.length)} highlighted articles`, 16, canvasHeight - 12);
    mapContext.fillStyle = '#33584a';
    mapContext.font = '600 10px system-ui';
    mapContext.fillText(isLeafView() ? 'BiomedBERT · proposed local subtopics' : 'BiomedBERT · broad research groups', 17, 21);
    drawLabels();
    drawSelectedPublication();
    $('mapViewNote').textContent = ['names_counts', 'counts'].includes(state.labelMode)
      ? 'Labels show mapped articles per category (highlighted / total when filtered).' : '';
    $('zoomLevel').textContent = Math.round(zoom * 100) + '%';
  }

  /** Draw the selected publication above the points and category labels. */
  function drawSelectedPublication() {
    if (!state.selectedPMID) return;
    const selected = positions.find(item => String(item.record.PMID) === state.selectedPMID);
    if (!selected) return;

    const { x, y } = selected;
    mapContext.save();

    // Halo and outlined ring keep the selection visible over dense points.
    mapContext.beginPath();
    mapContext.arc(x, y, 13, 0, Math.PI * 2);
    mapContext.fillStyle = 'rgba(20, 107, 98, 0.15)';
    mapContext.fill();

    mapContext.beginPath();
    mapContext.arc(x, y, 7, 0, Math.PI * 2);
    mapContext.strokeStyle = '#ffffff';
    mapContext.lineWidth = 4;
    mapContext.stroke();
    mapContext.strokeStyle = '#146b62';
    mapContext.lineWidth = 2;
    mapContext.stroke();

    const text = `PMID ${state.selectedPMID}`;
    mapContext.font = '600 11px system-ui';
    mapContext.textBaseline = 'middle';
    const width = mapContext.measureText(text).width + 20;
    const labelX = Math.max(4, Math.min(x + 16, canvasWidth - width - 4));
    const labelY = Math.max(4, Math.min(y - 13, canvasHeight - 30));

    mapContext.fillStyle = '#146b62';
    mapContext.beginPath();
    if (typeof mapContext.roundRect === 'function') {
      mapContext.roundRect(labelX, labelY, width, 26, 5);
    } else {
      mapContext.rect(labelX, labelY, width, 26);
    }
    mapContext.fill();
    mapContext.fillStyle = '#ffffff';
    mapContext.fillText(text, labelX + 10, labelY + 13);
    mapContext.restore();
  }

  /**
   * Coalesce repeated interaction events into one draw per animation frame.
   */
  function requestDraw() {
    if (drawQueued) return;
    drawQueued = true;
    requestAnimationFrame(() => { drawQueued = false; draw(); });
  }

  function focusCategory(id) {
    const meta = categoryInfo(id);
    state.group = meta.group;
    state.subgroup = meta.sub;
    state.page = 0;
    refreshGroups();
    update();
    renderMetrics();
  }

  function renderLegend() {
    const keys = isLeafView() ? leafIDs : groupIDs();
    const counts = {};
    docs.forEach(record => { const key = categoryID(record); counts[key] = (counts[key] || 0) + 1; });
    $('legend').innerHTML = keys.map(key => {
      const meta = categoryInfo(key);
      const selected = state.group === meta.group && (!state.subgroup || state.subgroup === meta.sub);
      return `<button data-category="${escapeHTML(key)}" aria-pressed="${selected}"><span class="swatch" style="background:${meta.color}"></span><span>${escapeHTML(key)} · ${escapeHTML(meta.name)} <span class="count">${formatNumber(counts[key] || 0)}</span></span></button>`;
    }).join('');
  }

  /**
   * Hit-test visible article positions within a ten-pixel radius (squared distance < 100).
   */
  function nearest(x, y) {
    let best = null, distance = 100;
    for (const position of positions) {
      const squared = (position.x - x) ** 2 + (position.y - y) ** 2;
      if (squared < distance) { distance = squared; best = position; }
    }
    return best;
  }
  const labelAt = (x, y) => labelBoxes.find(box => x >= box.x && x <= box.x + box.w && y >= box.y && y <= box.y + box.h);

  /**
   * Clear the publication selection in the inspector, table and canvas.
   * Group and search filters remain active.
   */
  function clearArticleSelection() {
    if (!state.selectedPMID) return;
    state.selectedPMID = null;

    const info = $('articleInfo');
    info.classList.remove('is-selected');
    info.innerHTML = `
      <div class="eyebrow">Selected publication</div>
      <p>Select any point on the map to inspect its publication.</p>
    `;

    document.querySelectorAll('#articleTable tbody tr.selected')
      .forEach(row => row.classList.remove('selected'));
    $('tooltip').style.display = 'none';
    requestDraw();
  }

  /** Render the selected publication and its optional bibliographic details. */
  function articleDetail(record) {
    state.selectedPMID = String(record.PMID);

    const group = recordGroup(record);
    const sub = recordSubtopic(record);
    const info = $('articleInfo');
    info.hidden = false;
    info.classList.add('is-selected');

    info.innerHTML = `
      <div class="publication-status">
        <span class="selection-dot"></span>
        PUBLICATION SELECTED
        <button id="clearPublication" class="publication-close" type="button"
                aria-label="Clear publication selection" title="Clear selection">
          &times;
        </button>
      </div>
      <strong class="selected-publication-title">
        ${escapeHTML(record.Title)}
      </strong>
      <div class="publication-metadata">
        <span>${escapeHTML(record.Year)}</span>
        <span>PMID ${escapeHTML(record.PMID)}</span>
      </div>
      <p>${escapeHTML(displayName(group, sub))}</p>
      <a class="publication-link"
         href="${pubmedURL(record.PMID)}"
         target="_blank" rel="noopener noreferrer">
        View publication on PubMed ↗
      </a>
      <details>
        <summary>Authors &amp; affiliations</summary>
        <p><strong>Authors:</strong> ${escapeHTML(record.Authors.join('; ') || 'Not available')}</p>
        <p><strong>Affiliations:</strong> ${escapeHTML(record.Affiliations.join(' · ') || 'Not available')}</p>
      </details>
    `;

    document.querySelectorAll('#articleTable tbody tr').forEach(row => {
      const button = row.querySelector('button[data-pmid]');
      row.classList.toggle('selected', button?.dataset.pmid === state.selectedPMID);
    });
    info.querySelector('.publication-close').addEventListener('click', clearArticleSelection);
    requestDraw();
  }

  /**
   * Zoom around a fixed canvas position so the point under the pointer stays in place.
   */
  function zoomAt(factor, x = canvasWidth / 2, y = canvasHeight / 2) {
    const next = Math.max(0.5, Math.min(20, zoom * factor));
    panX = x - canvasWidth / 2 - (x - canvasWidth / 2 - panX) * next / zoom;
    panY = y - canvasHeight / 2 - (y - canvasHeight / 2 - panY) * next / zoom;
    zoom = next;
    requestDraw();
  }

  function resetView() { zoom = 1; panX = panY = 0; requestDraw(); }

  /**
   * Register pointer, wheel and keyboard interaction once.
   * Pointer capture preserves dragging when the pointer leaves the canvas.
   */
  function bindMapEvents() {
    document.addEventListener('click', event => {
      if (!state.selectedPMID) return;

      const insideSelection = event.target.closest(
        '.canvasbox, #articleInfo, #articleTable, .map-toolbar-actions'
      );

      if (!insideSelection) {
        clearArticleSelection();
      }
    });
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') {
        clearArticleSelection();
      }
    });
    canvas.addEventListener('pointerdown', event => {
      if (!event.isPrimary) return;
      drag = { x: event.clientX, y: event.clientY }; draggedDistance = 0;
      canvas.setPointerCapture(event.pointerId);
    });
    canvas.addEventListener('pointermove', event => {
      const bounds = canvas.getBoundingClientRect(), x = event.clientX - bounds.left, y = event.clientY - bounds.top;
      if (drag) {
        const dx = event.clientX - drag.x, dy = event.clientY - drag.y;
        draggedDistance += Math.abs(dx) + Math.abs(dy); panX += dx; panY += dy;
        drag = { x: event.clientX, y: event.clientY };
        $('tooltip').style.display = 'none'; requestDraw(); return;
      }
      const hit = labelAt(x, y) ? null : nearest(x, y);
      if (!hit) { $('tooltip').style.display = 'none'; return; }
      const record = hit.record, group = recordGroup(record);
      $('tooltip').innerHTML = `<strong>${escapeHTML(record.Title)}</strong><br>PMID ${escapeHTML(record.PMID)} · ${escapeHTML(record.Year)}<br>${escapeHTML(displayName(group))}`;
      $('tooltip').style.display = 'block';
      $('tooltip').style.left = Math.max(3, Math.min(x + 12, canvasWidth - $('tooltip').offsetWidth - 6)) + 'px';
      $('tooltip').style.top = Math.max(3, Math.min(y + 12, canvasHeight - $('tooltip').offsetHeight - 6)) + 'px';
    });
    canvas.addEventListener('pointerup', event => {
      if (!drag) return;
      drag = null;
      if (canvas.hasPointerCapture(event.pointerId)) canvas.releasePointerCapture(event.pointerId);
      if (draggedDistance > 4) return;
      const bounds = canvas.getBoundingClientRect(), x = event.clientX - bounds.left, y = event.clientY - bounds.top;
      const label = labelAt(x, y), hit = nearest(x, y);
      if (label) {
        clearArticleSelection();
        focusCategory(label.key);
      } else if (hit) {
        if (state.selectedPMID === String(hit.record.PMID)) {
          clearArticleSelection();
        } else {
          articleDetail(hit.record);
        }
      } else {
        clearArticleSelection();
      }
    });
    canvas.addEventListener('pointercancel', () => { drag = null; });
    canvas.addEventListener('lostpointercapture', () => { drag = null; });
    canvas.addEventListener('pointerleave', () => { $('tooltip').style.display = 'none'; });
    canvas.addEventListener('wheel', event => {
      event.preventDefault();
      const bounds = canvas.getBoundingClientRect();
      zoomAt(Math.exp(-event.deltaY * 0.001), event.clientX - bounds.left, event.clientY - bounds.top);
    }, { passive: false });
    canvas.addEventListener('keydown', event => {
      if (!['+', '=', '-', '0', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'].includes(event.key)) return;
      event.preventDefault();
      if (event.key === '+' || event.key === '=') zoomAt(1.2);
      if (event.key === '-') zoomAt(1 / 1.2);
      if (event.key === '0') resetView();
      if (event.key === 'ArrowLeft') panX -= 25;
      if (event.key === 'ArrowRight') panX += 25;
      if (event.key === 'ArrowUp') panY -= 25;
      if (event.key === 'ArrowDown') panY += 25;
      requestDraw();
    });
  }

  // 8. Publication browser and coordinated view updates.

  /**
   * Render the first three authors and any later matching signatures in their
   * original order. Ellipsis controls mark omitted names. The full list
   * replaces the preview when expanded rather than repeating visible authors.
   */
  function renderAuthorCell(record) {
    const authors = Array.isArray(record.Authors) ? record.Authors : [];
    if (!authors.length) return '—';
    const matched = new Set(publicationMatches.get(record.i)?.authors || []);
    const format = author => matched.has(author)
      ? '<strong>' + escapeHTML(author) + '</strong>'
      : escapeHTML(author);
    const full = authors.map(format).join(', ');
    const displayed = [];
    let last = -1;
    let omitted = false;
    const ellipsis = '<button type="button" class="authors-ellipsis" aria-expanded="false" aria-label="Show all authors" title="Show all authors">…</button>';
    authors.forEach((author, i) => {
      if (i >= 3 && !matched.has(author)) return;
      if (last >= 0) {
        if (i > last + 1) {
          displayed.push(' ' + ellipsis + ' ');
          omitted = true;
        } else {
          displayed.push(', ');
        }
      }
      displayed.push(format(author));
      last = i;
    });
    if (last < authors.length - 1) {
      displayed.push(' ' + ellipsis);
      omitted = true;
    }
    const preview = displayed.join('');
    if (!omitted) return preview;
    return '<span class="authors-preview">' + preview + '</span>'
      + '<span class="authors-expanded" hidden>' + full
      + ' <button type="button" class="authors-ellipsis authors-collapse" aria-expanded="true" aria-label="Show fewer authors" title="Show fewer authors">−</button></span>';
  }

  /**
   * Render one page of filtered articles. Interpretation examples are supplied
   * independently and intentionally do not follow the search or year filters.
   */
  function renderArticles() {
    const start = state.page * PAGE_SIZE;
    const records = visibleDocs.slice(start, start + PAGE_SIZE);
    const rows = records.map(record => {
      const group = recordGroup(record);
      const sub = recordSubtopic(record);

      return `<tr${String(record.PMID) === state.selectedPMID ? ' class="selected"' : ''}><td><a href="${pubmedURL(record.PMID)}" target="_blank" rel="noopener noreferrer">${escapeHTML(record.PMID)} ↗</a></td><td>${escapeHTML(record.Year)}</td><td class="topic-cell"><span>${escapeHTML(sub || group)}</span>${escapeHTML(displayName(group, sub))}</td><td class="authors-cell">${renderAuthorCell(record)}</td><td class="title-cell"><button class="article-title-button" data-pmid="${escapeHTML(record.PMID)}">${escapeHTML(record.Title)}</button></td></tr>`;
    }).join('');
    $('articleTable').innerHTML = `<table><caption class="sr-only">Publication records matching the current filters</caption><colgroup><col class="pub-col-pmid"><col class="pub-col-year"><col class="pub-col-topic"><col class="pub-col-authors"><col class="pub-col-title"></colgroup><thead><tr><th scope="col">PMID</th><th scope="col">Year</th><th scope="col">Research topic</th><th scope="col">Authors</th><th scope="col">Publication title</th></tr></thead><tbody>${rows || '<tr><td colspan="5" class="empty-results">No articles match these filters. Try a different search or year.</td></tr>'}</tbody></table>`;
    $('articlePage').textContent = visibleDocs.length ? `${formatNumber(start + 1)}–${formatNumber(Math.min(start + PAGE_SIZE, visibleDocs.length))} of ${formatNumber(visibleDocs.length)}` : 'No results';
    $('prevArticles').disabled = state.page === 0;
    $('nextArticles').disabled = start + PAGE_SIZE >= visibleDocs.length;
    $('resultSummary').textContent = `${formatNumber(visibleDocs.length)} publications${visibleDocs.length !== docs.length ? ' match your selection' : ' available to explore'}`;
    $('activeFilterNote').textContent = state.group ? displayName(state.group, state.subgroup) : 'All research groups';
    let examples = [];
    if (state.group) {
      examples = state.subgroup ? corpus.subexamples.filter(record => record.subtopic_id === state.subgroup)
        : corpus.solutions[state.solution].examples.filter(record => String(record.tema_id) === state.group);
    }
    $('examples').innerHTML = state.group ? `<h3>Example articles for interpretation</h3><p>Supplied examples of the selected topic. These examples are independent of the publication search and year filters.</p>${examples.map(record => `<details><summary>${escapeHTML(record.Title)}</summary><p class="muted">${record.tipo === 'central' ? 'Central example' : record.tipo === 'aleatorio' ? 'Random example' : 'Supplied example'} · <a href="${pubmedURL(record.PMID)}" target="_blank" rel="noopener noreferrer">PMID ${escapeHTML(record.PMID)} ↗</a></p><p>${escapeHTML(record.Abstract)}</p></details>`).join('') || '<p>No examples were supplied for this topic.</p>'}` : '';
  }

  /** Synchronize the filtered table, inspector, legend and map selection. */

  function update() {
    const hierarchy = state.solution === DEFAULT_SOLUTION;
    if (!hierarchy) state.mapMode = 'parents';
    $('mapMode').value = state.mapMode;
    $('mapMode').querySelector('option[value="subgroups"]').disabled = !hierarchy;
    filterDocs();
    syncEditor();
    renderLegend();
    renderArticles();
    requestDraw();
    if (state.selectedPMID) {
      const selected = byPMID.get(state.selectedPMID);
      if (!selected || !visibleDocIndices.has(selected.i)) clearArticleSelection();
      else articleDetail(selected);
    }
  }

  // 9. Clustering evaluation: supplied summaries and individual seeds.

  /**
   * Map supplied global or local summary fields into a shared display shape without recalculation.
   */
  function summaries() {
    if (state.scope === 'global') return Object.entries(corpus.solutions).map(([key, item]) => ({
      key, mean: +item.summary.silhouette_original_media, sd: +item.summary.silhouette_original_sd,
      ari: +item.summary.ari_medio, minARI: +item.summary.ari_minimo,
      groups: +item.summary.grupos_mediana, range: `${item.summary.grupos_min}–${item.summary.grupos_max}`,
      seed: +item.summary.semilla_representativa
    }));
    return corpus.localSummary.map(item => ({ key: `Group ${item.tema_padre} · K=${item.k}`,
      parent: +item.tema_padre, k: +item.k, mean: +item.silhouette_media, sd: +item.silhouette_sd,
      ari: +item.ari_medio, minARI: +item.ari_minimo, groups: +item.k, range: item.k,
      seed: +item.semilla_representativa }));
  }

  /**
   * Normalize global and local seed field names while preserving their supplied values.
   */
  function seeds() {
    if (state.scope === 'global') return corpus.seedMetrics.map(item => ({ key: item.solucion,
      seed: +item.seed, groups: +item.grupos, silhouette: +item.silhouette_original,
      inertia: item.inertia_espacio_ajuste === '' ? '' : +item.inertia_espacio_ajuste,
      min_size: +item.grupo_minimo, max_size: +item.grupo_maximo,
      small_groups: +item.grupos_menos_10, groups_in_sample: +item.grupos_presentes_muestra,
      groups_absent_from_sample: +item.grupos_ausentes_muestra }));
    return corpus.localSeeds.map(item => ({ key: `Group ${item.parent_group} · K=${item.k}`,
      seed: +item.seed, groups: +(item.grupos_activos ?? item.grupos),
      silhouette: +(item.silhouette_coseno_original ?? item.silhouette_original ?? item.silhouette),
      inertia: item.inertia_pca ?? item.inertia ?? '', min_size: +(item.grupo_minimo ?? item.tamano_minimo),
      max_size: +(item.grupo_maximo ?? item.tamano_maximo), small_groups: item.grupos_menos_10 ?? '' }));
  }
  const isChosen = row => state.scope === 'global' ? row.key === state.solution
    : state.solution === DEFAULT_SOLUTION && +state.group === row.parent && corpus.names.selected_k[state.group] === row.k;

  /**
   * Retain integer values and the existing six-decimal precision used by metric tables.
   */
  function formatMetricValue(value) {
    if (typeof value === 'number') {
      return Number.isInteger(value) ? value : value.toFixed(6);
    }
    return value ?? '';
  }

  function table(element, records, columns, selected = () => false) {
    const heading = columns.map(([, text]) => `<th scope="col">${escapeHTML(text)}</th>`).join('');
    const body = records.map(record => {
      const cells = columns.map(([key]) => `<td>${escapeHTML(formatMetricValue(record[key]))}</td>`).join('');
      return `<tr${selected(record) ? ' class="selected"' : ''}>${cells}</tr>`;
    }).join('');
    element.innerHTML = `<table><thead><tr>${heading}</tr></thead><tbody>${body}</tbody></table>`;
  }

  /**
   * Render original seed values and supplied mean ± standard deviation as an accessible SVG.
   */
  function plotMetrics(rows, runs) {
    const compact = state.scope === 'global' && !showAllGlobalSolutions;
    const width = 1050, left = state.scope === 'global' ? 250 : 180, right = 105;
    const top = 32, rowHeight = 28;
    const height = top + rows.length * rowHeight + 38;
    const values = [...runs.map(row => row.silhouette), ...rows.flatMap(row => [row.mean - row.sd, row.mean + row.sd])].filter(Number.isFinite);
    const low = Math.min(0, ...values) - 0.003, high = Math.max(...values) + 0.004;
    const x = value => left + (value - low) / (high - low) * (width - left - right);
    let svg = `<svg viewBox="0 0 ${width} ${height}" role="img" aria-labelledby="metricChartTitle metricChartDesc"><title id="metricChartTitle">Silhouette values by clustering solution</title><desc id="metricChartDesc">Individual seeds, mean and one standard deviation. Exact values are available in the summary table below.</desc>`;
    for (let i = 0; i <= 5; i++) {
      const value = low + (high - low) * i / 5;
      svg += `<line x1="${x(value)}" y1="14" x2="${x(value)}" y2="${height - 28}" stroke="#e3eae5"/><text x="${x(value)}" y="${height - 8}" text-anchor="middle" font-size="11" fill="#67796e">${value.toFixed(3)}</text>`;
    }
    rows.forEach((row, i) => {
      const y = top + i * rowHeight, color = isChosen(row) ? '#146b62' : '#75887c';
      if (isChosen(row)) svg += `<rect x="0" y="${y - 13}" width="${width}" height="27" rx="4" fill="#edf5ef"/>`;
      svg += `<text x="${left - 12}" y="${y + 4}" text-anchor="end" font-size="11" fill="#304f40">${escapeHTML(state.scope === 'global' ? solutionName(row.key) : row.key)}</text><line x1="${x(row.mean - row.sd)}" x2="${x(row.mean + row.sd)}" y1="${y}" y2="${y}" stroke="${color}" stroke-width="3"/>`;
      runs.filter(run => run.key === row.key && Number.isFinite(run.silhouette)).forEach((run, j) => {
        svg += `<circle cx="${x(run.silhouette)}" cy="${y + (j - 2) * 2}" r="3" fill="#b2c0b5"><title>Seed ${run.seed}: ${run.silhouette}</title></circle>`;
      });
      svg += `<circle cx="${x(row.mean)}" cy="${y}" r="4" fill="${color}"/><text x="${width - right + 14}" y="${y + 4}" font-size="11" fill="#304f40">${row.mean.toFixed(compact ? 4 : 5)}</text>`;
    });
    $('metricPlot').innerHTML = svg + '</svg>';
  }

  function renderSeedTable() {
    const filter = $('seedFilter').value;
    table($('seedTable'), seeds().filter(row => (state.scope !== 'global' || comparableGlobalKeys.includes(row.key)) && (!filter || row.key === filter)
    ), [
      ['key', 'Solution'], ['seed', 'Seed'], ['groups', 'Groups'], ['silhouette', 'Original-space silhouette'],
      ['inertia', 'Fit-space inertia'], ['min_size', 'Smallest group'], ['max_size', 'Largest group'],
      ['small_groups', 'Groups <10'], ...(state.scope === 'global'
        ? [['groups_in_sample', 'Groups in sample'], ['groups_absent_from_sample', 'Groups absent from sample']] : [])
    ]);
  }

  let showAllGlobalSolutions = false;

  // Compact comparison: three configurations per method/representation,
  // with comparable median group counts. The complete comparison and
  // unfiltered metrics export remain available.
  const comparableGlobalKeys = [
    'kmeans_k5', 'kmeans_k10',
    'pca50_k5', 'pca50_k10',
    'pca100_k5', 'pca100_k10',
    'leiden_r0.5', 'leiden_r1'
  ];

  function comparableGlobalSolutions(rows) {
    const byKey = new Map(rows.map(row => [row.key, row]));
    return comparableGlobalKeys.map(key => byKey.get(key)).filter(Boolean);
  }

  function renderMetrics() {
    const rows = summaries(), runs = seeds(), current = rows.find(isChosen);
    const global = state.scope === 'global';
    const compact = global && !showAllGlobalSolutions;
    const displayed = compact ? comparableGlobalSolutions(rows) : rows;
    const visibleKeys = new Set(displayed.map(row => row.key));
    const displayedRuns = runs.filter(run => visibleKeys.has(run.key));

    $('metricViewControls').hidden = !global;
    $('toggleMetricSolutions').textContent = showAllGlobalSolutions
      ? 'View 12 selected solutions' : `View all ${rows.length} solutions`;
    $('toggleMetricSolutions').setAttribute('aria-expanded', String(showAllGlobalSolutions));
    $('metricViewNote').textContent = compact
      ? 'Comparable configurations · 5, 10 and 15 groups'
      : `Full comparison: ${rows.length} solutions`;
    for (const scope of ['global', 'local']) {
      const tab = $(scope + 'Tab'), active = scope === state.scope;
      tab.classList.toggle('active', active); tab.setAttribute('aria-selected', String(active)); tab.tabIndex = active ? 0 : -1;
    }
    $('evaluationPanel').setAttribute('aria-labelledby', state.scope + 'Tab');
    $('localMetricNote').hidden = state.scope !== 'local';
    $('metricBrief').innerHTML = `<div><span class="caption">${state.scope === 'global' ? 'CURRENT SOLUTION' : 'SELECTED LOCAL PROPOSAL'}</span><strong class="solution-value">${current ? escapeHTML(state.scope === 'global' ? solutionName(current.key) : current.key) : 'Select a Leiden parent'}</strong></div><div><span class="caption">MEAN SILHOUETTE</span><strong>${current ? current.mean.toFixed(5) : '—'}</strong></div><div><span class="caption">MEAN ARI</span><strong>${current ? current.ari.toFixed(3) : '—'}</strong></div><div><span class="caption">EVALUATED RUNS</span><strong>${formatNumber(runs.length)}</strong></div>`;
    plotMetrics(displayed, displayedRuns);
    if (compact) {
      const featured = displayed.map(row => ({
        ...row, label: solutionName(row.key),
        mean: row.mean.toFixed(4), ari: row.ari.toFixed(3)
      }));
      table($('summaryTable'), featured, [
        ['label', 'Solution'], ['groups', 'Median groups / K'], ['range', 'Group range'],
        ['mean', 'Mean silhouette'], ['ari', 'Mean ARI']
      ], isChosen);
    } else {
      table($('summaryTable'), rows, [['key', 'Solution'], ['groups', 'Median groups / K'], ['range', 'Group range'],
        ['mean', 'Mean silhouette'], ['sd', 'Silhouette SD'], ['ari', 'Mean ARI'], ['minARI', 'Minimum ARI'], ['seed', 'Representative seed']], isChosen);
    }
    setOptions($('seedFilter'), [['', 'All runs'], ...displayed.map(row => [row.key, row.key])], current?.key || '');
    renderSeedTable();
  }

  // 10. Browser-generated downloads and reproducibility exports.

  /**
   * Download a browser-generated file and release its object URL after the click is processed.
   */
  function downloadBlob(filename, blob) {
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = filename;
    document.body.append(anchor);
    anchor.click();
    anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), DOWNLOAD_URL_LIFETIME_MS);
  }

  function download(filename, content, type = 'application/json;charset=utf-8') {
    downloadBlob(filename, new Blob([content], { type }));
  }

  /**
   * Serialize the established CSV column order with a UTF-8 BOM and CRLF rows.
   * Escape quotes and guard text cells against spreadsheet formula interpretation.
   */
  function csvText(records) {
    const keys = ['PMID', 'Year', 'Title', 'solution', 'group', 'group_name', 'subtopic_id', 'subtopic_name', 'UMAP1', 'UMAP2', 'Authors', 'Affiliations', 'MatchedAuthors', 'MatchedFields', 'SearchQuery'];
    const cell = value => {
      let text = String(value ?? '');
      // Prevent spreadsheet formula interpretation in downloaded metadata.
      if (typeof value !== 'number' && /^[\s]*[=+@-]/.test(text)) text = "'" + text;
      return '"' + text.replace(/"/g, '""') + '"';
    };
    return '\ufeff' + [keys.map(cell).join(','), ...records.map(record => keys.map(key => cell(record[key])).join(','))].join('\r\n');
  }

  /**
   * Apply pending search text before exporting the active selection and reviewed topic names.
   */
  function exportArticles() {
    clearTimeout(searchTimer);
    filterDocs();
    const rows = visibleDocs.map(record => {
      const group = recordGroup(record);
      const sub = recordSubtopic(record);
      return { PMID: record.PMID, Year: record.Year, Title: record.Title, solution: state.solution,
        group, group_name: displayName(group), subtopic_id: sub, subtopic_name: sub ? displayName(group, sub) : '',
        UMAP1: Number(record.UMAP1), UMAP2: Number(record.UMAP2),
        Authors: (record.Authors || []).join('; '),
        Affiliations: (record.Affiliations || []).join(' | '),
        MatchedAuthors: (publicationMatches.get(record.i)?.authors || []).join('; '),
        MatchedFields: (publicationMatches.get(record.i)?.fields || []).join('; '),
        SearchQuery: activePublicationSearch?.raw || '' };
    });
    download('bioinformatics_spain_articles.csv', csvText(rows), 'text/csv;charset=utf-8');
    update(); notify(`${formatNumber(rows.length)} article records exported.`);
  }

  /**
   * Draw the current filtered view before encoding the map as PNG.
   */
  function exportMap() {
    clearTimeout(searchTimer);
    filterDocs();
    layerKey = '';
    draw();
    canvas.toBlob(blob => {
      if (!blob) { notify('The map could not be exported. Please try again.'); return; }
      downloadBlob(`bioinformatics_spain_${isLeafView() ? 'subtopics' : state.solution}.png`, blob);
      notify('Map exported with the current labels and filters.');
    }, 'image/png');
  }

  /** Open a print-ready map document using the current filtered view. */
  function exportMapPDF() {
    const pdfWindow = window.open('', '_blank');

    if (!pdfWindow) {
      notify('Please allow pop-ups to export the map.');
      return;
    }

    clearTimeout(searchTimer);
    update();
    layerKey = '';
    draw();

    const image = canvas.toDataURL('image/png');

    pdfWindow.document.write(`
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <title>Bioinformatics Spain - UMAP</title>

        <style>
          @page {
            size: A4 landscape;
            margin: 14mm;
          }

          body {
            font-family: Arial, sans-serif;
            color: #172d39;
            margin: 0;
          }

          h1 {
            font-size: 22px;
            margin-bottom: 5px;
          }

          p {
            font-size: 12px;
            color: #64748b;
          }

          img {
            display: block;
            width: 100%;
            max-height: 135mm;
            object-fit: contain;
          }

          footer {
            margin-top: 12px;
            padding-top: 8px;
            border-top: 1px solid #dddddd;
            font-size: 10px;
          }
        </style>
      </head>

      <body>
        <h1>Bioinformatics in Spain · 2000–2025</h1>

        <p>Semantic topic map · BiomedBERT · UMAP</p>

        <p>
          ${escapeHTML(solutionName(state.solution))}
          · ${formatNumber(visibleDocs.length)} highlighted publications
        </p>

        <img class="pdf-map" src="${image}" alt="UMAP topic map">

        <footer>
          Bioinformatics in Spain — Research Explorer
        </footer>
      </body>
      </html>
    `);

    pdfWindow.document.close();

    const pdfImage = pdfWindow.document.querySelector('.pdf-map');

    const printMap = () => {
      pdfWindow.focus();
      pdfWindow.print();
    };

    if (pdfImage.complete) {
      printMap();
    } else {
      pdfImage.addEventListener('load', printMap, { once: true });
    }
  }

  /** Export all supplied metric runs, irrespective of the compact chart view. */

  function exportMetrics() {
    download('bioinformatics_spain_metrics.json', JSON.stringify({
      global_summaries: Object.fromEntries(Object.entries(corpus.solutions).map(([key, value]) => [key, value.summary])),
      global_runs: corpus.seedMetrics,
      local_summaries: corpus.localSummary,
      local_runs: corpus.localSeeds
    }, null, 2));
  }

  /** Export the public provenance record supplied with the corpus. */

  function exportProvenance() {
    download('bioinformatics_spain_provenance.json', JSON.stringify(corpus.provenance, null, 2));
  }

  // 11. Review import and export.
  // Retain the review schema version and coordinate fingerprint for compatibility.

  function exportReviews() {
    download('bioinformatics_spain_reviews.json', JSON.stringify({ format: REVIEW_FORMAT, version: REVIEW_VERSION,
      coordinate_sha256: corpusFingerprint, exported_at: new Date().toISOString(), reviews }, null, 2));
    notify('Review file exported.');
  }

  /**
   * Validate format, version, corpus fingerprint and entries before merging imported edits.
   */
  async function importReviews(event) {
    const file = event.target.files[0];
    if (!file) return;
    try {
      if (file.size > MAX_REVIEW_FILE_BYTES) throw new Error('The review file must be smaller than 2 MB.');
      const parsed = JSON.parse(await file.text());
      if (parsed.format !== REVIEW_FORMAT || parsed.version !== REVIEW_VERSION || parsed.coordinate_sha256 !== corpusFingerprint) {
        throw new Error('This review file does not match the current compendium.');
      }
      const imported = cleanReviews(parsed.reviews);
      if (Object.keys(imported).length !== Object.keys(parsed.reviews || {}).length) throw new Error('The review file contains invalid entries.');
      reviews = { ...reviews, ...imported };
      saveReviews(`${Object.keys(imported).length} reviews imported. Matching entries were updated.`);
      refreshGroups();
      update();
    } catch (error) { notify(error instanceof SyntaxError ? 'This file is not valid JSON.' : error.message); }
    finally { event.target.value = ''; }
  }

  function applyReview() {
    const key = currentKey(), name = $('nameEdit').value.trim();
    if (!key) return;
    if (!name) { $('saveStatus').textContent = 'Enter a name before saving.'; $('nameEdit').focus(); return; }
    reviews[key] = { name: name.slice(0, REVIEW_NAME_LIMIT), notes: $('notesEdit').value.trim().slice(0, REVIEW_NOTES_LIMIT) };
    saveReviews();
    refreshGroups();
    update();
  }

  function restoreReview() {
    const key = currentKey();
    if (key) { delete reviews[key]; saveReviews('Original proposal restored.'); refreshGroups(); update(); }
  }

  // 12. Event binding and application initialization.

  /**
   * Wire selection controls, pagination and accessible evaluation tabs once.
   */
  function bindInterfaceEvents() {
    $('solution').addEventListener('change', () => {
      state.solution = $('solution').value;
      state.group = state.subgroup = '';
      state.page = 0;
      refreshGroups();
      update();
      renderMetrics();
    });
    $('group').addEventListener('change', () => {
      state.group = $('group').value;
      state.subgroup = '';
      state.page = 0;
      refreshSubgroups();
      update();
      renderMetrics();
    });
    $('subgroup').addEventListener('change', () => {
      state.subgroup = $('subgroup').value;
      state.page = 0;
      if (state.subgroup) state.mapMode = 'subgroups';
      update();
    });
    $('search').addEventListener('input', () => {
      clearTimeout(searchTimer);
      state.page = 0;
      searchTimer = setTimeout(update, SEARCH_DEBOUNCE_MS);
    });
    for (const id of ['year', 'sort']) $(id).addEventListener('change', () => { state.page = 0; update(); });
    $('clearFilters').addEventListener('click', () => {
      clearTimeout(searchTimer);
      $('search').value = $('year').value = '';
      state.group = state.subgroup = '';
      state.page = 0;
      refreshGroups();
      update();
      renderMetrics();
    });
    $('mapMode').addEventListener('change', () => { state.mapMode = $('mapMode').value; update(); });
    $('labelMode').addEventListener('change', () => { state.labelMode = $('labelMode').value; requestDraw(); });
    $('legend').addEventListener('click', event => {
      const button = event.target.closest('button[data-category]');
      if (button) focusCategory(button.dataset.category);
    });
    $('articleTable').addEventListener('click', event => {
      const authorsToggle = event.target.closest('button.authors-ellipsis');
      if (authorsToggle) {
        const cell = authorsToggle.closest('.authors-cell');
        if (!cell) return;
        const showFull = !authorsToggle.classList.contains('authors-collapse');
        cell.querySelector('.authors-preview').hidden = showFull;
        cell.querySelector('.authors-expanded').hidden = !showFull;
        const nextControl = cell.querySelector(showFull
          ? '.authors-expanded .authors-ellipsis'
          : '.authors-preview .authors-ellipsis');
        if (nextControl) nextControl.focus({preventScroll: true});
        return;
      }
      const button = event.target.closest('button[data-pmid]');
      if (!button) return;
      const record = byPMID.get(button.dataset.pmid);
      if (record) { articleDetail(record); notify(`Selected PMID ${record.PMID}; details appear below the map.`); }
    });
    $('zoomIn').addEventListener('click', () => zoomAt(1.25));
    $('zoomOut').addEventListener('click', () => zoomAt(0.8));
    $('resetView').addEventListener('click', resetView);
    $('expandMap').addEventListener('click', () => {
      const expanded = $('mapGrid').classList.toggle('expanded');
      $('expandMap').textContent = expanded ? 'Restore layout' : 'Expand map';
      $('expandMap').setAttribute('aria-expanded', String(expanded)); resize();
    });
    $('prevArticles').addEventListener('click', () => { if (state.page > 0) state.page--; renderArticles(); $('articleTable').scrollTop = 0; });
    $('nextArticles').addEventListener('click', () => { if ((state.page + 1) * PAGE_SIZE < visibleDocs.length) state.page++; renderArticles(); $('articleTable').scrollTop = 0; });
    $('toggleMetricSolutions').addEventListener('click', () => {
      showAllGlobalSolutions = !showAllGlobalSolutions;
      renderMetrics();
    });
    function selectScope(scope) { state.scope = scope; renderMetrics(); }
    for (const scope of ['global', 'local']) {
      $(scope + 'Tab').addEventListener('click', () => selectScope(scope));
      $(scope + 'Tab').addEventListener('keydown', event => {
        if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
        event.preventDefault();
        const next = event.key === 'Home' ? 'global' : event.key === 'End' ? 'local' : scope === 'global' ? 'local' : 'global';
        selectScope(next); $(next + 'Tab').focus();
      });
    }
    $('seedFilter').addEventListener('change', renderSeedTable);
  }

  /**
   * Populate selectors, corpus totals and provenance, then render the initial view.
   */
  function initializeInterface() {
    setOptions($('solution'), comparableGlobalKeys.map(key => [key,
      solutionName(key) + (key === DEFAULT_SOLUTION ? ' · proposed hierarchy' : '')]), state.solution);
    setOptions($('labelMode'), [['names_counts', 'Names + article counts'], ['names', 'Names'],
      ['ids', 'IDs'], ['counts', 'Article counts'], ['hidden', 'Hidden']], state.labelMode);
    setOptions($('year'), [['', 'All years'], ...[...new Set(docs.map(record => record.Year))].sort().reverse().map(year => [year, year])], '');
    $('corpusCount').textContent = formatNumber(corpus.provenance.corpus_articles);
    $('plottedCount').textContent = formatNumber(docs.length);
    $('coverageNote').textContent = `${(docs.length / corpus.provenance.corpus_articles * 100).toFixed(1)}% of the full compendium`;
    $('broadCount').textContent = formatNumber(Object.keys(corpus.names.parent_names).length);
    $('solutionCount').textContent = formatNumber(comparableGlobalKeys.length);
    $('runsNote').textContent = `${formatNumber(corpus.seedMetrics.length)} global runs · five seeds each`;
    const provenance = corpus.provenance;
    const method = provenance.method_config || {};
    const index = method.index_config || {};
    const params = method.parameters || {};
    const local = provenance.local_exploration || {};
    const list = values => Array.isArray(values) ? values.join(', ') : 'Not specified';
    const pca = (method.pca || []).map(item =>
      `${item.dimensions} dimensions (${(item.variance_explained * 100).toFixed(1)}% variance)`).join('; ');
    const versionNames = {python: 'Python', numpy: 'NumPy', sklearn: 'scikit-learn',
      scipy: 'SciPy', igraph: 'igraph', leidenalg: 'leidenalg', matplotlib: 'Matplotlib'};
    const versions = Object.entries(method.versions || {}).map(([key, value]) =>
      `${versionNames[key] || key} ${value}`).join(' · ');
    const entries = [
      ['Publication compendium', `${formatNumber(provenance.corpus_articles)} publications · ${formatNumber(docs.length)} mapped`],
      ['Model and representation', `${provenance.model_family || 'BiomedBERT'} · ${index.dimensions || '—'} embedding dimensions · frozen encoder`],
      ['Text fragmentation', `${index.chunk_tokens || '—'} tokens per fragment · ${index.overlap ?? '—'} token overlap`],
      ['Pooling and normalisation', 'Mean of non-special token vectors; fragment and article L2 normalisation'],
      ['Global evaluation', `${Object.keys(corpus.solutions).length} clustering solutions · ${corpus.seedMetrics.length} runs`],
      ['K-means configurations', `K = ${list(params.ks)} · ${params.n_init || '—'} initialisations`],
      ['PCA configurations', pca || 'Not specified'],
      ['Leiden configurations', `Resolutions ${list(params.resolutions)} · ${params.neighbors || '—'} graph neighbours`],
      ['Random seeds', list(params.seeds)],
      ['Silhouette', `Cosine distance in original embedding space · ${formatNumber(provenance.global_silhouette_sample_size)} sampled articles`],
      ['Local exploration', `K = ${list(local.ks)} · ${local.runs || '—'} evaluated runs`],
      ['Scientific software', versions || 'Not specified']
    ];
    table($('provenance'), entries.map(([parameter, value]) => ({parameter, value})),
      [['parameter', 'Parameter'], ['value', 'Configuration']]);
    refreshGroups();
    update();
    renderMetrics();
    resize();
  }

  /**
   * Keep canvas geometry synchronized with layout changes, with a window-resize fallback.
   */
  function observeMapSize() {
    if ('ResizeObserver' in window) new ResizeObserver(resize).observe(canvas.parentElement);
    else window.addEventListener('resize', resize);
  }

  /**
   * Update aria-current from visible sections without changing document scroll position.
   */
  function observeNavigation() {
    if ('IntersectionObserver' in window) {
      const observer = new IntersectionObserver(entries => {
        for (const entry of entries) if (entry.isIntersecting) {
          document.querySelectorAll('.nav-links a').forEach(link => {
            if (link.hash === '#' + entry.target.id) link.setAttribute('aria-current', 'location');
            else link.removeAttribute('aria-current');
          });
        }
      }, { rootMargin: '-15% 0px -65% 0px' });
      document.querySelectorAll('main .section[id]').forEach(section => observer.observe(section));
    }
  }

  function bindExportEvents() {
    $('downloadArticles').addEventListener('click', exportArticles);
    $('downloadMap').addEventListener('click', exportMap);
    $('downloadMapPDF').addEventListener('click', exportMapPDF);
    $('downloadMetrics').addEventListener('click', exportMetrics);
    $('downloadProvenance').addEventListener('click', exportProvenance);
  }

  function bindReviewEvents() {
    $('exportReviews').addEventListener('click', exportReviews);
    $('importReviews').addEventListener('click', () => $('reviewFile').click());
    $('reviewFile').addEventListener('change', importReviews);
    $('applyName').addEventListener('click', applyReview);
    $('restoreName').addEventListener('click', restoreReview);
  }

  // Register handlers once, then render and observe the initialized document.
  bindMapEvents();
  bindExportEvents();
  bindReviewEvents();
  bindInterfaceEvents();
  initializeInterface();
  observeMapSize();
  observeNavigation();
})();