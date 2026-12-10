(function () {
  'use strict';

  const app = document.getElementById('app');
  const SECTION_TITLES = {
    home: 'Home', decisions: 'Decision log', brief: 'Creative brief', milestones: 'Weekly milestones',
    evidence: 'Evidence library', 'ai-log': 'AI use log', meetings: 'Meeting log', feedback: 'Feedback', pitch: 'Pitch room'
  };
  const STATE_LABEL = { open: 'Open', readonly: 'Read only', closed: 'Closed', upcoming: 'Upcoming', past_due: 'Past due' };
  const STATE_CLASS = { open: 'green', readonly: 'gray', closed: 'gray', upcoming: 'blue', past_due: 'amber', joined: 'green', invited: 'amber', removed: 'gray' };

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function badge(state, text) {
    return '<span class="badge ' + (STATE_CLASS[state] || 'gray') + '">' + esc(text || STATE_LABEL[state] || state) + '</span>';
  }

  // Small CSV reader that understands quoted cells.
  function parseCsv(text) {
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; }
        else if (ch === '"') quoted = false;
        else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && text[i + 1] === '\n') i++;
        row.push(cell); rows.push(row); row = []; cell = '';
      } else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    const header = (rows.shift() || []).map(function (h) { return h.trim().toLowerCase(); });
    return rows.filter(function (r) { return r.some(function (c) { return c.trim(); }) && !String(r[0]).trim().startsWith('#'); })
      .map(function (r) { const o = {}; header.forEach(function (h, i) { o[h] = (r[i] || '').trim(); }); return o; });
  }

  function getText(path) {
    return fetch(path, { cache: 'no-cache' }).then(function (r) { return r.ok ? r.text() : ''; }).catch(function () { return ''; });
  }

  function repoBase(settings) {
    const host = window.location.hostname;
    const org = settings.org || (host.endsWith('.github.io') ? host.split('.')[0] : 'org');
    return 'https://github.com/' + org + '/' + (settings.admin_repo || 'course-admin');
  }

  function render(settings, dash, csvs) {
    const base = repoBase(settings);
    const edit = function (file) { return base + '/edit/main/' + file; };
    document.getElementById('updated').textContent = dash && dash.updated ? 'Last change recorded ' + new Date(dash.updated).toLocaleString() : '';

    let html = '<section class="actions">' +
      '<a class="button primary" href="' + base + '/actions/workflows/sync.yml" target="_blank" rel="noopener">Run sync now</a>' +
      '<a class="button" href="' + edit('teams.csv') + '" target="_blank" rel="noopener">Edit teams</a>' +
      '<a class="button" href="' + edit('members.csv') + '" target="_blank" rel="noopener">Edit members</a>' +
      '<a class="button" href="' + edit('tasks.csv') + '" target="_blank" rel="noopener">Edit tasks</a>' +
      '<a class="button" href="' + edit('sections.csv') + '" target="_blank" rel="noopener">Lock or unlock sections</a>' +
      '<a class="button" href="' + edit('section-overrides.csv') + '" target="_blank" rel="noopener">Exceptions</a>' +
      '<a class="button" href="https://github.com/' + esc(settings.org) + '/' + esc(settings.template_repo) + '" target="_blank" rel="noopener">Team site template</a>' +
      '</section>';

    if (!dash) {
      html += '<div class="notice"><strong>The sync has not run yet.</strong> Finish the setup steps in the README of this repository, ' +
        'then click Run sync now. Until then this page shows the settings files only.</div>';
    }
    (dash && dash.problems || []).forEach(function (p) { html += '<div class="notice warn">' + esc(p) + '</div>'; });

    // Teams, grouped by semester and campus.
    const teams = dash ? dash.teams : csvs.teams.map(function (t) {
      return { repo: t.repo, semester: t.semester, campus: t.campus, brand: t.brand, name: t.team_name || t.brand, status: t.status || 'active',
        site: 'https://' + String(settings.org).toLowerCase() + '.github.io/' + t.repo + '/', url: 'https://github.com/' + settings.org + '/' + t.repo,
        members: csvs.members.filter(function (m) { return m.repo === t.repo; }).map(function (m) { return { username: m.username, display: m.display_name, status: 'not synced' }; }),
        open_threads: null, waiting_changes: null, errors: [] };
    });
    html += '<h2>Teams</h2>';
    const groups = {};
    teams.forEach(function (t) { const key = t.semester + ', ' + t.campus; (groups[key] = groups[key] || []).push(t); });
    Object.keys(groups).sort().forEach(function (key) {
      html += '<h3>' + esc(key) + '</h3><div class="table-wrap"><table><thead><tr><th>Team</th><th>Members</th><th>Open comments</th><th>Changes waiting for you</th><th>Last change</th><th>Frozen copies</th></tr></thead><tbody>';
      groups[key].forEach(function (t) {
        const members = (t.members || []).map(function (m) {
          return '<div>' + esc(m.display || m.username) + (m.username ? ' <span class="muted">@' + esc(m.username) + '</span>' : '') + ' ' + badge(m.status, m.status) + '</div>';
        }).join('') + (t.extras && t.extras.length ? '<div class="muted">Not in members.csv: ' + t.extras.map(esc).join(', ') + '</div>' : '');
        html += '<tr><td><a href="' + esc(t.site) + '" target="_blank" rel="noopener"><strong>' + esc(t.name) + '</strong></a><div class="muted">' + esc(t.brand) +
          (t.status === 'archived' ? ' ' + badge('closed', 'Archived') : '') + '</div><div class="small"><a href="' + esc(t.url) + '" target="_blank" rel="noopener">Repository</a></div>' +
          (t.errors && t.errors.length ? '<div class="error">' + t.errors.map(esc).join('<br>') + '</div>' : '') + '</td>' +
          '<td>' + (members || '<span class="muted">None yet</span>') + '</td>' +
          '<td>' + (t.open_threads == null ? '' : '<a href="' + esc(t.url) + '/issues" target="_blank" rel="noopener">' + t.open_threads + ' open of ' + t.threads + '</a>') + '</td>' +
          '<td>' + (t.waiting_changes == null ? '' : (t.waiting_changes ? '<a href="' + esc(t.url) + '/pulls" target="_blank" rel="noopener"><strong>' + t.waiting_changes + '</strong></a>' : '0')) + '</td>' +
          '<td>' + (t.last_change ? esc(new Date(t.last_change.date).toLocaleString()) + '<div class="muted">' + esc(t.last_change.who) + '</div>' : '') + '</td>' +
          '<td>' + ((t.snapshots || []).length ? t.snapshots.map(function (s) { return '<a href="' + esc(t.url) + '/tree/' + esc(s) + '" target="_blank" rel="noopener">' + esc(s.replace('snapshot-', '')) + '</a>'; }).join(', ') : '<span class="muted">None</span>') + '</td></tr>';
      });
      html += '</tbody></table></div>';
    });
    if (!teams.length) html += '<p class="muted">No teams yet. Add a row to teams.csv.</p>';

    // Sections.
    html += '<h2>Sections</h2><p class="muted">Open means students can edit. Read only means they can see but not edit. Closed means the section is listed with a lock and its content is hidden.</p>' +
      '<div class="table-wrap"><table><thead><tr><th>#</th><th>Section</th><th>Default</th><th>Exceptions</th></tr></thead><tbody>';
    Object.keys(SECTION_TITLES).forEach(function (id, i) {
      const row = csvs.sections.find(function (s) { return s.section === id; }) || { status: 'open' };
      const overrides = csvs.overrides.filter(function (o) { return o.section === id; })
        .map(function (o) { return esc(o.applies_to) + ' ' + badge(o.status); }).join('<br>');
      html += '<tr><td>' + (i + 1) + '</td><td>' + esc(row.title || SECTION_TITLES[id]) + '</td><td>' + badge(row.status || 'open') + '</td><td>' + (overrides || '<span class="muted">None</span>') + '</td></tr>';
    });
    html += '</tbody></table></div>';

    // Tasks.
    const tasks = dash ? dash.tasks : csvs.tasks.map(function (t) { return { id: t.task_id, title: t.title, section: t.section, applies_to: t.applies_to || 'all', opens: t.opens, due: t.due, status: t.status || 'auto' }; });
    html += '<h2>Tasks</h2><div class="table-wrap"><table><thead><tr><th>Task</th><th>Section</th><th>Applies to</th><th>Opens</th><th>Due</th><th>Status now</th></tr></thead><tbody>';
    tasks.forEach(function (t) {
      html += '<tr><td><strong>' + esc(t.title) + '</strong><div class="muted">' + esc(t.id) + '</div></td><td>' + esc(SECTION_TITLES[t.section] || t.section) + '</td><td>' + esc(t.applies_to) +
        '</td><td>' + esc(t.opens) + '</td><td>' + esc(t.due) + '</td><td>' + badge(t.status) + '</td></tr>';
    });
    html += '</tbody></table></div>';
    if (!tasks.length) html += '<p class="muted">No tasks yet. Add a row to tasks.csv.</p>';

    app.innerHTML = html;
  }

  Promise.all([
    getText('settings.json'), getText('dashboard.json'), getText('teams.csv'), getText('members.csv'),
    getText('sections.csv'), getText('section-overrides.csv'), getText('tasks.csv')
  ]).then(function (r) {
    let settings = {};
    let dash = null;
    try { settings = JSON.parse(r[0] || '{}'); } catch (e) { settings = {}; }
    try { dash = r[1] ? JSON.parse(r[1]) : null; } catch (e) { dash = null; }
    render(settings, dash, {
      teams: parseCsv(r[2]), members: parseCsv(r[3]), sections: parseCsv(r[4]), overrides: parseCsv(r[5]), tasks: parseCsv(r[6])
    });
  });
})();
