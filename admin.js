(function () {
  'use strict';

  // ---------------------------------------------------------------------------
  // The instructor dashboard. It reads and writes two files with your token:
  //   config.json  in this repository: teams, section locks, tasks
  //   roster.json  in the private course-records repository: students and teams
  // Saving starts the sync, which applies the change to GitHub in about a minute.
  // The token stays in this browser. It is never sent anywhere except api.github.com.
  // ---------------------------------------------------------------------------

  const API = 'https://api.github.com';
  const SECTIONS = [
    ['home', 'Home'], ['decisions', 'Decision log'], ['brief', 'Creative brief'], ['milestones', 'Weekly milestones'],
    ['evidence', 'Evidence library'], ['ai-log', 'AI use log'], ['meetings', 'Meeting log'], ['feedback', 'Feedback'], ['pitch', 'Pitch room']
  ];
  const SECTION_STATE_LABEL = { open: 'Open', readonly: 'Read only', closed: 'Closed' };
  const TASK_STATE_LABEL = { upcoming: 'Upcoming', open: 'Open', past_due: 'Late work accepted', closed: 'Closed' };
  const TASK_STATE_CLASS = { upcoming: 'blue', open: 'green', past_due: 'amber', closed: '' };
  const INVITE_LABEL = {
    none: ['Not invited yet', ''], invited: ['Invited', 'amber'], joined: ['Joined', 'green'], accepted: ['Joined, link username', 'amber'],
    failed: ['Invitation failed', 'red'], waiting_limit: ['Waiting to invite', 'blue'], in_org: ['Link username', 'amber'],
    bad_username: ['Username not found', 'red'], no_contact: ['Needs email or username', 'red'], no_team: ['', ''], removed: ['Removed', '']
  };
  const TERMS = ['Spring', 'Summer', 'Fall', 'Winter'];

  const app = document.getElementById('app');
  const tabsEl = document.getElementById('tabs');
  const topControls = document.getElementById('top-controls');
  const cohortSelect = document.getElementById('cohort-select');
  const saveBar = document.getElementById('save-bar');
  const modalBack = document.getElementById('modal-back');
  const modalTitle = document.getElementById('modal-title');
  const modalBody = document.getElementById('modal-body');

  const state = {
    token: '', user: '', settings: null,
    config: null, configSha: null, roster: null, rosterSha: null, recordsExists: true,
    invites: { students: {}, unmatched: {} }, status: null, lastRun: null,
    savedConfig: '', savedRoster: '', changedStudents: {},
    tab: 'people', cohort: '', search: ''
  };

  // ---------- helpers ----------

  function esc(v) {
    return String(v == null ? '' : v).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }
  function storage(kind) { try { return window[kind]; } catch (e) { return null; } }
  function remember(key, value) { const s = storage('localStorage'); if (s) try { s.setItem(key, value); } catch (e) { /* private mode */ } }
  function recall(key) { const s = storage('localStorage'); try { return s ? s.getItem(key) : null; } catch (e) { return null; } }
  function toast(text, bad) {
    const el = document.getElementById('toast');
    el.textContent = text; el.className = 'toast' + (bad ? ' bad' : ''); el.hidden = false;
    clearTimeout(toast.timer); toast.timer = setTimeout(function () { el.hidden = true; }, bad ? 9000 : 4500);
  }
  function encode64(text) { return btoa(unescape(encodeURIComponent(text))); }
  function decode64(text) { return decodeURIComponent(escape(atob(String(text).replace(/\s/g, '')))); }
  function slug(text) { return String(text || '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, ''); }
  function org() { return state.settings.org; }
  function adminRepo() { return state.settings.admin_repo || 'course-admin'; }
  function recordsRepo() { return state.settings.records_repo || 'course-records'; }
  function cohortKey(semester, campus) { return semester + '|' + campus; }
  function splitCohort(key) { const p = String(key || '').split('|'); return { semester: p[0] || '', campus: p[1] || '' }; }
  function same(a, b) { return String(a || '').trim().toLowerCase() === String(b || '').trim().toLowerCase(); }
  function inCohort(item) { const c = splitCohort(state.cohort); return same(item.semester, c.semester) && same(item.campus, c.campus); }
  function displayName(name) {
    const parts = String(name || '').split(',');
    return parts.length === 2 ? (parts[1].trim() + ' ' + parts[0].trim()) : String(name || '');
  }
  function timeAgo(iso) {
    if (!iso) return 'never';
    const minutes = Math.round((Date.now() - new Date(iso).getTime()) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return minutes + ' min ago';
    if (minutes < 60 * 24) return Math.round(minutes / 60) + ' h ago';
    return new Date(iso).toLocaleDateString();
  }
  function localText(value) {
    if (!value) return '';
    const d = new Date(String(value).replace(' ', 'T'));
    if (isNaN(d.getTime())) return value;
    return d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  }

  // ---------- GitHub API ----------

  function gh(method, path, body) {
    return fetch(path.indexOf('http') === 0 ? path : API + path, {
      method: method,
      headers: Object.assign({ Authorization: 'Bearer ' + state.token, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28' },
        body ? { 'Content-Type': 'application/json' } : {}),
      body: body ? JSON.stringify(body) : undefined,
      cache: 'no-store'
    }).then(function (r) {
      return r.text().then(function (text) {
        let data = null;
        try { data = text ? JSON.parse(text) : null; } catch (e) { data = text; }
        return { status: r.status, data: data, headers: r.headers };
      });
    });
  }

  function readJson(repo, path, fallback) {
    return gh('GET', '/repos/' + org() + '/' + repo + '/contents/' + path + '?ref=main').then(function (res) {
      if (res.status === 200) return { data: JSON.parse(decode64(res.data.content)), sha: res.data.sha, status: 200 };
      return { data: fallback, sha: null, status: res.status };
    });
  }

  function writeJson(repo, path, data, sha, message) {
    const body = { message: message, content: encode64(JSON.stringify(data, null, 2) + '\n'), branch: 'main' };
    if (sha) body.sha = sha;
    return gh('PUT', '/repos/' + org() + '/' + repo + '/contents/' + path, body).then(function (res) {
      if (res.status === 200 || res.status === 201) return res.data.content.sha;
      if (res.status === 409 || res.status === 422) throw new Error('This file was changed somewhere else since you opened the dashboard. Reload the page and make the change again.');
      throw new Error('GitHub refused the save (' + res.status + '). ' + ((res.data && res.data.message) || ''));
    });
  }

  function runSync() {
    return gh('POST', '/repos/' + org() + '/' + adminRepo() + '/actions/workflows/sync.yml/dispatches', { ref: 'main' }).then(function (res) {
      if (res.status !== 204) throw new Error('Could not start the sync (' + res.status + ').');
      setTimeout(refreshRun, 4000);
    });
  }

  function refreshRun() {
    return gh('GET', '/repos/' + org() + '/' + adminRepo() + '/actions/workflows/sync.yml/runs?per_page=1').then(function (res) {
      state.lastRun = res.status === 200 && res.data.workflow_runs && res.data.workflow_runs[0] ? res.data.workflow_runs[0] : null;
      showSyncState();
      if (state.lastRun && state.lastRun.status !== 'completed') setTimeout(refreshRun, 8000);
      else if (state.waitingForSync) { state.waitingForSync = false; reloadStatus(); }
    });
  }

  function showSyncState() {
    const el = document.getElementById('sync-state');
    const run = state.lastRun;
    if (!run) { el.innerHTML = '<span class="dot"></span>Sync has not run yet'; return; }
    if (run.status !== 'completed') { el.innerHTML = '<span class="dot run"></span>Sync is applying changes'; return; }
    const ok = run.conclusion === 'success';
    el.innerHTML = '<span class="dot ' + (ok ? 'ok' : 'bad') + '"></span>Sync ' + (ok ? 'finished ' : 'had a problem ') + esc(timeAgo(run.updated_at)) +
      (ok ? '' : ' <a href="' + esc(run.html_url) + '" target="_blank" rel="noopener noreferrer" style="color:#ffb3c0">details</a>');
  }

  function reloadStatus() {
    return Promise.all([
      readJson(recordsRepo(), 'invites.json', { students: {}, unmatched: {} }),
      readJson(recordsRepo(), 'status.json', null)
    ]).then(function (results) {
      state.invites = results[0].data || { students: {}, unmatched: {} };
      state.status = results[1].data;
      render();
    });
  }

  // ---------- sign in ----------

  function signInView(message) {
    tabsEl.hidden = true; topControls.hidden = true; saveBar.hidden = true;
    app.innerHTML = '<div class="signin"><h1>Sign in</h1>' +
      (message ? '<div class="notice bad">' + esc(message) + '</div>' : '') +
      '<p>This dashboard changes your course on GitHub, so it needs the token you made for the sync. Paste it once. Your password manager can save it.</p>' +
      '<form id="signin-form" autocomplete="on">' +
      '<label class="field"><span>GitHub username</span><input type="text" name="username" autocomplete="username" value="' + esc(state.settings.instructor_username) + '" readonly></label>' +
      '<label class="field"><span>Token</span><input type="password" name="password" id="token-input" autocomplete="current-password" required>' +
      '<div class="hint">The same token saved as the ADMIN_TOKEN secret. See the README for how to make one.</div></label>' +
      '<label class="check"><input type="checkbox" id="stay"> Stay signed in on this computer. Leave this off on a shared computer.</label>' +
      '<p><button class="button primary" type="submit">Sign in</button></p></form>' +
      '<p class="muted">The token is kept only in this browser and is sent only to GitHub.</p></div>';
    document.getElementById('signin-form').addEventListener('submit', function (event) {
      event.preventDefault();
      const token = document.getElementById('token-input').value.trim();
      const stay = document.getElementById('stay').checked;
      signIn(token, stay);
    });
  }

  function signIn(token, stay) {
    state.token = token;
    app.innerHTML = '<p class="muted">Signing in...</p>';
    gh('GET', '/user').then(function (res) {
      if (res.status !== 200) throw new Error('GitHub did not accept this token. It may have expired.');
      if (!same(res.data.login, state.settings.instructor_username)) throw new Error('This token belongs to ' + res.data.login + ', not to the instructor account.');
      const scopes = (res.headers.get('x-oauth-scopes') || '').split(',').map(function (s) { return s.trim(); });
      state.user = res.data.login;
      state.scopeWarning = scopes[0] && (scopes.indexOf('repo') === -1 || scopes.indexOf('workflow') === -1) ?
        'This token is missing the repo or workflow permission, so saving may fail.' : '';
      const keep = stay ? storage('localStorage') : storage('sessionStorage');
      try { if (keep) keep.setItem('admin-token', token); } catch (e) { /* storage blocked */ }
      return loadAll();
    }).catch(function (error) {
      forgetToken();
      signInView(error.message);
    });
  }

  function forgetToken() {
    state.token = '';
    ['localStorage', 'sessionStorage'].forEach(function (k) { const s = storage(k); try { if (s) s.removeItem('admin-token'); } catch (e) { /* ignore */ } });
  }

  // ---------- loading and saving ----------

  function loadAll() {
    return Promise.all([
      readJson(adminRepo(), 'config.json', { teams: [], sections: {}, section_overrides: {}, tasks: [] }),
      readJson(recordsRepo(), 'roster.json', { students: [] }),
      readJson(recordsRepo(), 'invites.json', { students: {}, unmatched: {} }),
      readJson(recordsRepo(), 'status.json', null),
      gh('GET', '/repos/' + org() + '/' + recordsRepo())
    ]).then(function (results) {
      state.config = Object.assign({ teams: [], sections: {}, section_overrides: {}, tasks: [] }, results[0].data);
      state.configSha = results[0].sha;
      state.roster = Object.assign({ students: [] }, results[1].data);
      state.rosterSha = results[1].sha;
      state.invites = results[2].data || { students: {}, unmatched: {} };
      state.status = results[3].data;
      state.recordsExists = results[4].status === 200;
      state.savedConfig = JSON.stringify(state.config);
      state.savedRoster = JSON.stringify(state.roster);
      state.changedStudents = {};
      const cohorts = allCohorts();
      const saved = recall('admin-cohort');
      state.cohort = cohorts.indexOf(saved) !== -1 ? saved : (cohorts[cohorts.length - 1] || '');
      tabsEl.hidden = false; topControls.hidden = false;
      render();
      refreshRun();
    });
  }

  function dirty() {
    return { config: JSON.stringify(state.config) !== state.savedConfig, roster: JSON.stringify(state.roster) !== state.savedRoster };
  }

  function updateSaveBar() {
    const d = dirty();
    saveBar.hidden = !(d.config || d.roster);
    const moved = Object.keys(state.changedStudents).length;
    document.getElementById('save-summary').textContent = 'You have unsaved changes' + (moved ? ' (' + moved + ' student' + (moved === 1 ? '' : 's') + ')' : '') + '. Nothing changes for students until you save.';
  }

  function ensureRecordsRepo() {
    if (state.recordsExists) return Promise.resolve();
    return gh('POST', '/orgs/' + org() + '/repos', { name: recordsRepo(), private: true, auto_init: true,
      description: 'Private course records: roster, invitations, and an archive of every comment thread.' }).then(function (res) {
      if (res.status !== 201 && res.status !== 422) throw new Error('Could not create the private records repository (' + res.status + ').');
      state.recordsExists = true;
      return new Promise(function (resolve) { setTimeout(resolve, 2500); });
    });
  }

  function save() {
    const d = dirty();
    const button = document.getElementById('save');
    button.disabled = true; button.textContent = 'Saving...';
    let chain = Promise.resolve();
    if (d.roster) {
      chain = chain.then(ensureRecordsRepo).then(function () {
        return writeJson(recordsRepo(), 'roster.json', state.roster, state.rosterSha, 'Update roster (dashboard)');
      }).then(function (sha) { state.rosterSha = sha; state.savedRoster = JSON.stringify(state.roster); });
    }
    if (d.config) {
      chain = chain.then(function () {
        return writeJson(adminRepo(), 'config.json', state.config, state.configSha, 'Update course settings (dashboard)');
      }).then(function (sha) { state.configSha = sha; state.savedConfig = JSON.stringify(state.config); });
    }
    chain.then(function () {
      state.changedStudents = {};
      state.waitingForSync = true;
      toast('Saved. The sync is applying it now, which takes about a minute.');
      render();
      // Saving config.json starts the sync by itself. A roster change alone starts it here.
      if (d.config) setTimeout(refreshRun, 5000);
      else return runSync();
    }).catch(function (error) {
      toast(error.message, true);
    }).then(function () {
      button.disabled = false; button.textContent = 'Save and apply';
      updateSaveBar();
    });
  }

  function discard() {
    state.config = JSON.parse(state.savedConfig);
    state.roster = JSON.parse(state.savedRoster);
    state.changedStudents = {};
    render();
  }

  // ---------- cohorts ----------

  function allCohorts() {
    const keys = {};
    (state.config.teams || []).forEach(function (t) { keys[cohortKey(t.semester, t.campus)] = 1; });
    Object.keys(state.config.sections || {}).forEach(function (k) { keys[k] = 1; });
    (state.config.tasks || []).forEach(function (t) { keys[cohortKey(t.semester, t.campus)] = 1; });
    (state.roster.students || []).forEach(function (s) { if (s.semester) keys[cohortKey(s.semester, s.campus)] = 1; });
    return Object.keys(keys).filter(function (k) { return k !== '|'; }).sort(function (a, b) {
      const pa = splitCohort(a), pb = splitCohort(b);
      const ya = parseInt(pa.semester, 10) || 0, yb = parseInt(pb.semester, 10) || 0;
      const ta = TERMS.indexOf(pa.semester.replace(/^\d+\s*/, '')), tb = TERMS.indexOf(pb.semester.replace(/^\d+\s*/, ''));
      return ya - yb || ta - tb || pa.campus.localeCompare(pb.campus);
    });
  }

  function renderCohortSelect() {
    const cohorts = allCohorts();
    cohortSelect.innerHTML = cohorts.length ? cohorts.map(function (k) {
      const c = splitCohort(k);
      return '<option value="' + esc(k) + '"' + (k === state.cohort ? ' selected' : '') + '>' + esc(c.semester + ', ' + c.campus) + '</option>';
    }).join('') : '<option value="">No semester yet</option>';
  }

  function newCohortModal() {
    const year = new Date().getFullYear();
    const years = [year, year + 1, year + 2];
    const campuses = state.settings.campuses || ['New Brunswick', 'Newark'];
    openModal('New semester or campus',
      '<p class="muted">Tasks, section locks, and students belong to one semester at one campus.</p>' +
      '<div class="row2"><label class="field"><span>Term</span><select id="nc-term">' + TERMS.map(function (t) { return '<option>' + t + '</option>'; }).join('') + '</select></label>' +
      '<label class="field"><span>Year</span><select id="nc-year">' + years.map(function (y) { return '<option>' + y + '</option>'; }).join('') + '</select></label></div>' +
      '<label class="field"><span>Campus</span><select id="nc-campus">' + campuses.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('') + '</select></label>' +
      '<label class="check"><input type="checkbox" id="nc-copy" checked> Copy tasks and section locks from the semester and campus shown now</label>' +
      '<div class="modal-actions"><button class="button" data-close>Cancel</button><button class="button primary" id="nc-add">Add</button></div>');
    document.getElementById('nc-add').addEventListener('click', function () {
      const semester = document.getElementById('nc-year').value + ' ' + document.getElementById('nc-term').value;
      const campus = document.getElementById('nc-campus').value;
      const key = cohortKey(semester, campus);
      const from = state.cohort;
      if (!state.config.sections[key]) {
        const base = document.getElementById('nc-copy').checked && state.config.sections[from] ? state.config.sections[from] : {};
        state.config.sections[key] = {};
        SECTIONS.forEach(function (s) { state.config.sections[key][s[0]] = base[s[0]] || 'open'; });
      }
      if (document.getElementById('nc-copy').checked && from && from !== key) copyTasks(from, key);
      state.cohort = key; remember('admin-cohort', key);
      closeModal(); render();
    });
  }

  function copyTasks(fromKey, toKey) {
    const from = splitCohort(fromKey), to = splitCohort(toKey);
    let added = 0;
    state.config.tasks.filter(function (t) { return same(t.semester, from.semester) && same(t.campus, from.campus); }).forEach(function (t) {
      const exists = state.config.tasks.some(function (o) { return o.id === t.id && same(o.semester, to.semester) && same(o.campus, to.campus); });
      if (!exists) { state.config.tasks.push(Object.assign({}, t, { semester: to.semester, campus: to.campus, status: 'auto' })); added++; }
    });
    return added;
  }

  // ---------- modal ----------

  function openModal(title, html) {
    modalTitle.textContent = title;
    modalBody.innerHTML = html;
    modalBack.hidden = false;
    modalBody.querySelectorAll('[data-close]').forEach(function (b) { b.addEventListener('click', closeModal); });
    const first = modalBody.querySelector('input:not([type=checkbox]):not([readonly]), select, textarea');
    if (first) first.focus();
  }
  function closeModal() { modalBack.hidden = true; modalBody.innerHTML = ''; }

  // ---------- render ----------

  function render() {
    renderCohortSelect();
    tabsEl.querySelectorAll('.tab').forEach(function (b) { b.classList.toggle('active', b.dataset.tab === state.tab); });
    const waiting = waitingChanges().length;
    const countEl = document.getElementById('waiting-count');
    countEl.hidden = !waiting; countEl.textContent = waiting;
    let html = state.scopeWarning ? '<div class="notice warn">' + esc(state.scopeWarning) + '</div>' : '';
    if (!state.cohort && state.tab !== 'settings') {
      html += '<h1>Welcome</h1><p class="lead">Start by adding the semester and campus you are teaching. Then add students and teams.</p>' +
        '<button class="button primary" id="first-cohort">Add a semester and campus</button>';
      app.innerHTML = html;
      document.getElementById('first-cohort').addEventListener('click', newCohortModal);
      updateSaveBar();
      return;
    }
    if (state.tab === 'people') html += peopleView();
    else if (state.tab === 'tasks') html += tasksView();
    else if (state.tab === 'sections') html += sectionsView();
    else if (state.tab === 'settings') html += settingsView();
    else html += overviewView();
    app.innerHTML = html;
    if (state.tab === 'people') wirePeople();
    else if (state.tab === 'tasks') wireTasks();
    else if (state.tab === 'sections') wireSections();
    else if (state.tab === 'settings') wireSettings();
    else wireOverview();
    updateSaveBar();
  }

  // ---------- students and teams ----------

  function cohortTeams() { return (state.config.teams || []).filter(inCohort); }
  function cohortStudents() { return (state.roster.students || []).filter(inCohort); }

  function inviteState(student) {
    const record = (state.invites.students || {})[student.id] || {};
    if (student.status === 'removed') return { key: 'removed', record: record };
    if (!student.team) return { key: 'no_team', record: record };
    if (state.changedStudents[student.id] || !record.state || record.team !== student.team) {
      return { key: 'none', record: record, pending: true };
    }
    return { key: record.state, record: record };
  }

  function studentBadge(student) {
    const s = inviteState(student);
    if (s.key === 'no_team') return '';
    if (s.pending) return '<span class="badge">Saves on next sync</span>';
    const label = INVITE_LABEL[s.key] || [s.key, ''];
    const user = student.username || s.record.username;
    return '<span class="badge ' + label[1] + '">' + esc(label[0]) + '</span>' + (s.key === 'joined' && user ? ' <span class="muted">@' + esc(user) + '</span>' : '');
  }

  function matchesSearch(student) {
    if (!state.search) return true;
    const q = state.search.toLowerCase();
    return [student.name, student.email, student.username, (state.invites.students[student.id] || {}).username].some(function (v) { return String(v || '').toLowerCase().indexOf(q) !== -1; });
  }

  function cardHtml(student) {
    return '<div class="card' + (state.changedStudents[student.id] ? ' changed' : '') + '" draggable="true" data-student="' + esc(student.id) + '" tabindex="0">' +
      '<div class="name">' + esc(displayName(student.name) || student.email || student.username) + '</div>' +
      '<div class="sub">' + esc(student.email || (student.username ? '@' + student.username : 'No email')) + (student.section ? ', section ' + esc(student.section) : '') + '</div>' +
      '<div>' + studentBadge(student) + '</div></div>';
  }

  function peopleView() {
    const c = splitCohort(state.cohort);
    const teams = cohortTeams();
    const students = cohortStudents();
    const active = students.filter(function (s) { return s.status !== 'removed'; });
    const unassigned = active.filter(function (s) { return !s.team || !teams.some(function (t) { return t.repo === s.team; }); });
    let html = '<h1>Students and teams</h1><p class="lead">' + esc(c.semester + ', ' + c.campus) + '. Drag a student onto a team. ' +
      'When you save, each student gets a GitHub invitation by email that gives access to their own team only.</p>' +
      '<div class="toolbar"><button class="button primary" id="add-students">Add students</button><button class="button" id="new-team">New team</button>' +
      '<span class="spacer"></span><input class="search" id="search" type="search" placeholder="Find a student" value="' + esc(state.search) + '">' +
      '<span class="muted">' + active.length + ' students, ' + teams.length + ' teams</span></div>';
    if (!students.length) html += '<div class="notice">No students yet. Click <strong>Add students</strong> and drop in the roster file from Canvas.</div>';
    html += '<div class="board">';
    html += columnHtml(null, unassigned);
    teams.forEach(function (team) {
      html += columnHtml(team, active.filter(function (s) { return s.team === team.repo; }));
    });
    html += '</div>';
    const removed = students.filter(function (s) { return s.status === 'removed'; });
    if (removed.length) {
      html += '<details class="removed-list"><summary>' + removed.length + ' removed student' + (removed.length === 1 ? '' : 's') + '</summary><div class="table-wrap"><table><tbody>' +
        removed.map(function (s) { return '<tr><td>' + esc(displayName(s.name)) + '</td><td>' + esc(s.email) + '</td><td><button class="button small" data-restore="' + esc(s.id) + '">Restore</button></td></tr>'; }).join('') +
        '</tbody></table></div></details>';
    }
    return html;
  }

  function columnHtml(team, students) {
    const repo = team ? team.repo : '';
    const shown = students.filter(matchesSearch);
    let html = '<section class="column' + (team ? '' : ' unassigned') + '" data-team="' + esc(repo) + '"><div class="col-head">';
    if (team) {
      const unmatched = (state.invites.unmatched || {})[repo] || [];
      html += '<div class="col-title"><span>' + esc(team.name) + '</span><span class="col-meta">' + students.length + '</span></div>' +
        '<div class="col-meta">' + esc(team.brand) + (team.status === 'archived' ? ', archived' : '') + '</div>' +
        '<div class="col-actions"><a class="linkish" href="https://' + esc(org().toLowerCase()) + '.github.io/?team=' + esc(repo) + '#home" target="_blank" rel="noopener noreferrer">Open site</a>' +
        '<button class="linkish" data-edit-team="' + esc(repo) + '">Edit team</button></div>' +
        (unmatched.length ? '<div class="col-meta" style="margin-top:4px">Joined but not matched: ' + unmatched.map(function (u) { return '@' + esc(u); }).join(', ') + '</div>' : '');
    } else {
      html += '<div class="col-title"><span>Not on a team</span><span class="col-meta">' + students.length + '</span></div><div class="col-meta">Students here are not invited yet.</div>';
    }
    html += '</div><div class="col-body">' + (shown.length ? shown.map(cardHtml).join('') : '<div class="col-empty">' + (team ? 'Drop students here' : 'Everyone is on a team') + '</div>') + '</div></section>';
    return html;
  }

  function findStudent(id) { return state.roster.students.find(function (s) { return s.id === id; }); }

  function moveStudent(id, repo) {
    const student = findStudent(id);
    if (!student || (student.team || '') === repo) return;
    student.team = repo;
    state.changedStudents[id] = true;
    render();
  }

  function wirePeople() {
    document.getElementById('add-students').addEventListener('click', addStudentsModal);
    document.getElementById('new-team').addEventListener('click', function () { teamModal(null); });
    const search = document.getElementById('search');
    search.addEventListener('input', function () {
      state.search = search.value;
      const pos = search.selectionStart;
      render();
      const again = document.getElementById('search');
      again.focus(); again.setSelectionRange(pos, pos);
    });
    app.querySelectorAll('[data-edit-team]').forEach(function (b) {
      b.addEventListener('click', function () { teamModal(state.config.teams.find(function (t) { return t.repo === b.dataset.editTeam; })); });
    });
    app.querySelectorAll('[data-restore]').forEach(function (b) {
      b.addEventListener('click', function () { const s = findStudent(b.dataset.restore); s.status = 'active'; state.changedStudents[s.id] = true; render(); });
    });
    app.querySelectorAll('.card').forEach(function (card) {
      card.addEventListener('dragstart', function (e) { e.dataTransfer.setData('text/plain', card.dataset.student); e.dataTransfer.effectAllowed = 'move'; card.classList.add('dragging'); });
      card.addEventListener('dragend', function () { card.classList.remove('dragging'); });
      card.addEventListener('click', function () { studentModal(findStudent(card.dataset.student)); });
      card.addEventListener('keydown', function (e) { if (e.key === 'Enter') studentModal(findStudent(card.dataset.student)); });
    });
    app.querySelectorAll('.column').forEach(function (col) {
      col.addEventListener('dragover', function (e) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; col.classList.add('over'); });
      col.addEventListener('dragleave', function (e) { if (!col.contains(e.relatedTarget)) col.classList.remove('over'); });
      col.addEventListener('drop', function (e) {
        e.preventDefault(); col.classList.remove('over');
        moveStudent(e.dataTransfer.getData('text/plain'), col.dataset.team);
      });
    });
  }

  function studentModal(student) {
    if (!student) return;
    const s = inviteState(student);
    const teams = cohortTeams();
    const unmatched = (state.invites.unmatched || {})[student.team] || [];
    const user = student.username || s.record.username || '';
    openModal(displayName(student.name) || 'Student',
      '<div class="row2"><label class="field"><span>Name</span><input type="text" id="sm-name" value="' + esc(student.name) + '"></label>' +
      '<label class="field"><span>Email</span><input type="email" id="sm-email" value="' + esc(student.email) + '"></label></div>' +
      '<div class="row2"><label class="field"><span>Team</span><select id="sm-team"><option value="">Not on a team</option>' +
      teams.map(function (t) { return '<option value="' + esc(t.repo) + '"' + (t.repo === student.team ? ' selected' : '') + '>' + esc(t.name) + '</option>'; }).join('') + '</select></label>' +
      '<label class="field"><span>GitHub username</span><input type="text" id="sm-user" list="sm-unmatched" value="' + esc(user) + '" placeholder="Filled in when they join">' +
      '<datalist id="sm-unmatched">' + unmatched.map(function (u) { return '<option value="' + esc(u) + '">'; }).join('') + '</datalist>' +
      '<div class="hint">' + (unmatched.length ? 'People who joined this team but are not matched yet: ' + unmatched.map(function (u) { return '@' + esc(u); }).join(', ') : 'Usually filled in by the sync.') + '</div></label></div>' +
      '<p>Status: ' + studentBadge(student) + (s.record.detail ? ' <span class="muted">' + esc(s.record.detail) + '</span>' : '') + '</p>' +
      '<div class="modal-actions">' +
      (student.status === 'removed' ? '' : '<button class="button danger" id="sm-remove">Remove from course</button>') +
      (['failed', 'invited', 'waiting_limit'].indexOf(s.key) !== -1 ? '<button class="button" id="sm-resend">Send the invitation again</button>' : '') +
      '<span style="flex:1"></span><button class="button" data-close>Cancel</button><button class="button primary" id="sm-done">Done</button></div>');
    document.getElementById('sm-done').addEventListener('click', function () {
      const before = JSON.stringify(student);
      student.name = document.getElementById('sm-name').value.trim();
      student.email = document.getElementById('sm-email').value.trim().toLowerCase();
      student.team = document.getElementById('sm-team').value;
      const typed = document.getElementById('sm-user').value.trim().replace(/^@/, '');
      if (typed !== (s.record.username || '')) student.username = typed;
      if (JSON.stringify(student) !== before) state.changedStudents[student.id] = true;
      closeModal(); render();
    });
    const remove = document.getElementById('sm-remove');
    if (remove) remove.addEventListener('click', function () { student.status = 'removed'; state.changedStudents[student.id] = true; closeModal(); render(); });
    const resend = document.getElementById('sm-resend');
    if (resend) resend.addEventListener('click', function () { student.resend_after = new Date().toISOString().replace(/\.\d+Z$/, 'Z'); state.changedStudents[student.id] = true; closeModal(); render(); });
  }

  function repoNameFor(brand) {
    const c = splitCohort(state.cohort);
    const year = (c.semester.match(/\d{4}/) || [''])[0];
    const term = { Spring: 'sp', Summer: 'su', Fall: 'fa', Winter: 'wi' }[c.semester.replace(/^\d+\s*/, '')] || slug(c.semester);
    const words = slug(c.campus).split('-').filter(Boolean);
    const campus = { 'New Brunswick': 'nb', Newark: 'nwk', Camden: 'cam' }[c.campus] || (words.length > 1 ? words.map(function (w) { return w[0]; }).join('') : (words[0] || '').slice(0, 4));
    return [year + term, campus, slug(brand)].filter(Boolean).join('-');
  }

  function teamModal(team) {
    const isNew = !team;
    const t = team || { brand: '', name: '', repo: '', status: 'active' };
    openModal(isNew ? 'New team' : 'Edit team',
      '<label class="field"><span>Brand</span><input type="text" id="tm-brand" value="' + esc(t.brand) + '" placeholder="Peloton"></label>' +
      '<label class="field"><span>Team name shown on the site</span><input type="text" id="tm-name" value="' + esc(t.name) + '" placeholder="Team Peloton"></label>' +
      '<label class="field"><span>Site address</span><input type="text" id="tm-repo" value="' + esc(t.repo) + '"' + (isNew ? '' : ' readonly') + '>' +
      '<div class="hint">' + (isNew ? 'Filled in from the semester, campus, and brand. Lowercase letters, numbers, and dashes.' : 'The address cannot change after the site exists.') + '</div></label>' +
      (isNew ? '' : '<label class="check"><input type="checkbox" id="tm-archived"' + (t.status === 'archived' ? ' checked' : '') + '> Archived. The site stays online and becomes read only.</label>') +
      '<div class="modal-actions"><button class="button" data-close>Cancel</button><button class="button primary" id="tm-save">' + (isNew ? 'Add team' : 'Done') + '</button></div>');
    const brand = document.getElementById('tm-brand'), name = document.getElementById('tm-name'), repo = document.getElementById('tm-repo');
    if (isNew) {
      brand.addEventListener('input', function () {
        if (!name.dataset.touched) name.value = brand.value ? 'Team ' + brand.value : '';
        if (!repo.dataset.touched) repo.value = repoNameFor(brand.value);
      });
      name.addEventListener('input', function () { name.dataset.touched = '1'; });
      repo.addEventListener('input', function () { repo.dataset.touched = '1'; });
    }
    document.getElementById('tm-save').addEventListener('click', function () {
      const c = splitCohort(state.cohort);
      const value = repo.value.trim().toLowerCase();
      if (!brand.value.trim()) { toast('Enter the brand.', true); return; }
      if (isNew) {
        if (!/^[a-z0-9][a-z0-9-]*$/.test(value)) { toast('The site address can use only lowercase letters, numbers, and dashes.', true); return; }
        if (state.config.teams.some(function (o) { return o.repo === value; })) { toast('A team with that address already exists.', true); return; }
        state.config.teams.push({ repo: value, semester: c.semester, campus: c.campus, brand: brand.value.trim(), name: name.value.trim() || 'Team ' + brand.value.trim(), status: 'active' });
      } else {
        team.brand = brand.value.trim();
        team.name = name.value.trim() || team.name;
        team.status = document.getElementById('tm-archived').checked ? 'archived' : 'active';
      }
      closeModal(); render();
    });
  }

  // ---------- adding students from a Canvas file ----------

  function parseCsv(text) {
    const rows = [];
    let row = [], cell = '', quoted = false;
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (quoted) {
        if (ch === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (ch === '"') quoted = false; else cell += ch;
      } else if (ch === '"') quoted = true;
      else if (ch === ',' || ch === '\t') { row.push(cell); cell = ''; }
      else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(cell); rows.push(row); row = []; cell = ''; }
      else cell += ch;
    }
    if (cell || row.length) { row.push(cell); rows.push(row); }
    return rows.map(function (r) { return r.map(function (c) { return c.trim(); }); }).filter(function (r) { return r.some(Boolean); });
  }

  // Reads a Canvas gradebook export (Student, ID, SIS User ID, SIS Login ID, Section), any file with name and
  // email columns, or pasted lines such as "Maya Lee, ml123@scarletmail.rutgers.edu".
  function readRoster(text, domain) {
    const rows = parseCsv(text.replace(/^﻿/, ''));
    if (!rows.length) return [];
    const header = rows[0].map(function (h) { return h.toLowerCase(); });
    const col = function () { for (let i = 0; i < arguments.length; i++) { const k = header.indexOf(arguments[i]); if (k !== -1) return k; } return -1; };
    const nameCol = col('student', 'name', 'student name', 'full name'), emailCol = col('email', 'e-mail', 'email address');
    const firstCol = col('first name', 'first'), lastCol = col('last name', 'last');
    const loginCol = col('sis login id', 'login id', 'netid', 'net id'), sectionCol = col('section');
    const hasHeader = nameCol !== -1 || emailCol !== -1 || loginCol !== -1 || firstCol !== -1;
    const people = [];
    (hasHeader ? rows.slice(1) : rows).forEach(function (r) {
      let name, email = '', login = '', section = '';
      if (hasHeader) {
        name = nameCol !== -1 ? r[nameCol] : ((r[lastCol] || '') + (r[firstCol] ? ', ' + r[firstCol] : ''));
        email = emailCol !== -1 ? (r[emailCol] || '') : '';
        login = loginCol !== -1 ? (r[loginCol] || '') : '';
        section = sectionCol !== -1 ? (r[sectionCol] || '') : '';
      } else {
        const joined = r.join(', ');
        const found = joined.match(/[^\s,<>;]+@[^\s,<>;]+/);
        email = found ? found[0] : '';
        name = joined.replace(email, '').replace(/[<>]/g, '').replace(/,\s*$/, '').replace(/^\s*,/, '').trim();
      }
      if (!name && !email) return;
      if (/points possible/i.test(name) || /^student,\s*test$/i.test(name) || /^test student$/i.test(name)) return;
      if (!email && login && domain) email = login.toLowerCase() + '@' + domain;
      people.push({ name: name.replace(/\s+/g, ' ').trim(), email: email.toLowerCase(), sis_login: login.toLowerCase(), section: section.replace(/^.*?(\d+)\s*$/, '$1') });
    });
    return people;
  }

  function addStudentsModal() {
    const c = splitCohort(state.cohort);
    const domain = state.settings.email_domain || 'scarletmail.rutgers.edu';
    openModal('Add students to ' + c.semester + ', ' + c.campus,
      '<p class="muted">In Canvas, open <strong>Grades</strong>, then <strong>Export</strong>, and drop the downloaded file here. ' +
      'Emails are made from each student\'s NetID (SIS Login ID) unless the file has an email column.</p>' +
      '<div class="drop-zone" id="drop-zone" tabindex="0">Drop the Canvas file here, or click to choose it<input type="file" id="file-input" accept=".csv,.txt,text/csv" hidden></div>' +
      '<label class="field"><span>Or paste names and emails, one student per line</span><textarea id="paste" placeholder="Maya Lee, ml123@scarletmail.rutgers.edu"></textarea></label>' +
      '<label class="field"><span>Email domain for NetIDs</span><input type="text" id="domain" value="' + esc(domain) + '"></label>' +
      '<div id="preview"></div>' +
      '<div class="modal-actions"><button class="button" data-close>Cancel</button><button class="button primary" id="as-add" disabled>Add students</button></div>');
    let people = [];
    const zone = document.getElementById('drop-zone'), input = document.getElementById('file-input');
    function preview() {
      const existing = cohortStudents();
      people.forEach(function (p) {
        p.duplicate = existing.some(function (s) { return (p.email && same(s.email, p.email)) || (p.sis_login && same(s.sis_login, p.sis_login)); });
      });
      const fresh = people.filter(function (p) { return !p.duplicate; });
      document.getElementById('preview').innerHTML = people.length ?
        '<p><strong>' + fresh.length + ' new student' + (fresh.length === 1 ? '' : 's') + '</strong>' + (people.length > fresh.length ? ', ' + (people.length - fresh.length) + ' already added' : '') + '. Check that the emails look right.</p>' +
        '<div class="preview table-wrap"><table><thead><tr><th>Name</th><th>Email</th><th>Section</th><th></th></tr></thead><tbody>' +
        people.map(function (p) { return '<tr><td>' + esc(displayName(p.name)) + '</td><td>' + (p.email ? esc(p.email) : '<span class="badge red">No email</span>') + '</td><td>' + esc(p.section) + '</td><td>' + (p.duplicate ? '<span class="badge">Already added</span>' : '') + '</td></tr>'; }).join('') +
        '</tbody></table></div>' : '';
      document.getElementById('as-add').disabled = !fresh.length;
      document.getElementById('as-add').textContent = 'Add ' + fresh.length + ' student' + (fresh.length === 1 ? '' : 's');
    }
    function readText(text) { people = readRoster(text, document.getElementById('domain').value.trim()); preview(); }
    function readFile(file) {
      if (!file) return;
      const reader = new FileReader();
      reader.onload = function () { zone.textContent = file.name; zone.appendChild(input); readText(String(reader.result)); };
      reader.readAsText(file);
    }
    zone.addEventListener('click', function () { input.click(); });
    zone.addEventListener('keydown', function (e) { if (e.key === 'Enter') input.click(); });
    input.addEventListener('change', function () { readFile(input.files[0]); });
    zone.addEventListener('dragover', function (e) { e.preventDefault(); zone.classList.add('over'); });
    zone.addEventListener('dragleave', function () { zone.classList.remove('over'); });
    zone.addEventListener('drop', function (e) { e.preventDefault(); zone.classList.remove('over'); readFile(e.dataTransfer.files[0]); });
    document.getElementById('paste').addEventListener('input', function (e) { readText(e.target.value); });
    document.getElementById('domain').addEventListener('change', function () {
      const pasted = document.getElementById('paste').value;
      if (pasted) readText(pasted); else if (input.files[0]) readFile(input.files[0]);
    });
    document.getElementById('as-add').addEventListener('click', function () {
      people.filter(function (p) { return !p.duplicate; }).forEach(function (p) {
        const id = p.sis_login ? 'netid:' + p.sis_login : (p.email ? 'email:' + p.email : 'id:' + Date.now() + Math.random().toString(36).slice(2, 7));
        state.roster.students.push({ id: id + ':' + slug(c.semester + '-' + c.campus), name: p.name, email: p.email, sis_login: p.sis_login, section: p.section,
          semester: c.semester, campus: c.campus, team: '', username: '', status: 'active', added: new Date().toISOString().slice(0, 10) });
      });
      closeModal(); render();
      toast('Added. Now drag students onto teams, then click Save and apply.');
    });
  }

  // ---------- tasks ----------

  function cohortTasks() {
    return (state.config.tasks || []).filter(inCohort).sort(function (a, b) { return String(a.opens).localeCompare(String(b.opens)) || String(a.id).localeCompare(String(b.id)); });
  }

  function lateOn(task) { return task.late === true || (task.late === undefined && task.lock_after_due === false); }
  function asDate(value) { return value ? new Date(String(value).replace(' ', 'T')) : null; }

  function taskNow(task) {
    const now = new Date();
    const opens = asDate(task.opens), due = asDate(task.due), until = asDate(task.late_until);
    if (task.status === 'open' || task.status === 'closed') return task.status;
    if (opens && now < opens) return 'upcoming';
    if (due && now > due) return lateOn(task) && (!until || now <= until) ? 'past_due' : 'closed';
    return 'open';
  }

  // Teams whose page changed after the deadline, as reported by the last sync.
  function lateTeams(task) {
    const out = [];
    ((state.status && state.status.teams) || []).forEach(function (t) {
      if (!cohortTeams().some(function (c) { return c.repo === t.repo; })) return;
      (t.late || []).forEach(function (l) { if (l.task === task.id) out.push({ team: t.name, last: l.last }); });
    });
    return out;
  }

  function tasksView() {
    const c = splitCohort(state.cohort);
    const tasks = cohortTasks();
    let html = '<h1>Tasks</h1><p class="lead">Tasks for ' + esc(c.semester + ', ' + c.campus) + '. A task opens and closes its page for every team here, and for no team in another semester or campus. ' +
      'Change any date right in the table. Times are ' + esc(zoneLabel()) + '. When a deadline passes, each team site gets a frozen copy for grading, and any change after it is marked late.</p>' +
      '<div class="toolbar"><button class="button primary" id="add-task">Add task</button><button class="button" id="copy-tasks">Copy tasks from another semester or campus</button></div>';
    if (!tasks.length) return html + '<div class="notice">No tasks yet for this semester and campus.</div>';
    html += '<div class="table-wrap"><table class="task-table"><thead><tr><th>Task</th><th>Opens</th><th>Due</th><th>Late work</th><th>Now</th><th>Control</th><th></th></tr></thead><tbody>';
    tasks.forEach(function (t) {
      const now = taskNow(t);
      const index = state.config.tasks.indexOf(t);
      const mode = t.status === 'open' || t.status === 'closed' ? t.status : 'auto';
      const late = lateOn(t);
      const lates = lateTeams(t);
      html += '<tr><td><strong>' + esc(t.title) + '</strong><div class="muted small">' + esc(t.file || t.id + '.md') + '</div>' +
        (t.instructions ? '<div class="muted small">' + esc(t.instructions) + '</div>' : '') +
        (lates.length ? '<div class="late-list">Late: ' + lates.map(function (l) { return esc(l.team) + ' (' + esc(localText(l.last)) + ')'; }).join(', ') + '</div>' : '') + '</td>' +
        '<td><input type="datetime-local" class="date-input" data-task="' + index + '" data-field="opens" value="' + esc(toInput(t.opens)) + '"></td>' +
        '<td><input type="datetime-local" class="date-input" data-task="' + index + '" data-field="due" value="' + esc(toInput(t.due)) + '"></td>' +
        '<td class="late-cell"><label class="check-inline"><input type="checkbox" data-task="' + index + '" data-field="late"' + (late ? ' checked' : '') + '> Accept late</label>' +
        (late ? '<div class="muted small">until</div><input type="datetime-local" class="date-input" data-task="' + index + '" data-field="late_until" value="' + esc(toInput(t.late_until)) + '">' +
          '<div class="muted small">Empty means until you close it.</div>' : '<div class="muted small">Locks at the deadline.</div>') + '</td>' +
        '<td><span class="badge ' + (TASK_STATE_CLASS[now] || '') + '">' + esc(TASK_STATE_LABEL[now]) + '</span></td>' +
        '<td><div class="seg" data-task="' + index + '">' + [['auto', 'Follow dates'], ['open', 'Open now'], ['closed', 'Closed']].map(function (o) {
          return '<button type="button" data-mode="' + o[0] + '" class="' + (mode === o[0] ? 'on ' + (o[0] === 'auto' ? '' : o[0]) : '') + '">' + o[1] + '</button>';
        }).join('') + '</div></td>' +
        '<td class="nowrap"><button class="button small" data-edit-task="' + index + '">Edit</button> <button class="button small danger" data-delete-task="' + index + '">Delete</button></td></tr>';
    });
    return html + '</tbody></table></div><p class="muted">Changes here are saved with the Save and apply bar at the bottom of the page.</p>';
  }

  // Applies one inline change to a task, refusing times that are out of order.
  function setTaskField(task, field, value) {
    const next = Object.assign({}, task);
    if (field === 'late') { next.late = value; next.lock_after_due = !value; if (!value) next.late_until = ''; }
    else next[field] = value;
    const opens = asDate(next.opens), due = asDate(next.due), until = asDate(next.late_until);
    if (opens && due && due <= opens) return 'The due time must be after the open time.';
    if (due && until && until <= due) return 'The late deadline must be after the due time.';
    Object.assign(task, next);
    return '';
  }

  function wireTasks() {
    app.querySelectorAll('.task-table [data-field]').forEach(function (input) {
      input.addEventListener('change', function () {
        const task = state.config.tasks[Number(input.dataset.task)];
        const value = input.type === 'checkbox' ? input.checked : fromInput(input.value);
        const problem = setTaskField(task, input.dataset.field, value);
        if (problem) toast(problem, true);
        render();
      });
    });
    document.getElementById('add-task').addEventListener('click', function () { taskModal(null); });
    document.getElementById('copy-tasks').addEventListener('click', copyTasksModal);
    app.querySelectorAll('.seg[data-task] button').forEach(function (b) {
      b.addEventListener('click', function () { state.config.tasks[Number(b.parentNode.dataset.task)].status = b.dataset.mode; render(); });
    });
    app.querySelectorAll('[data-edit-task]').forEach(function (b) { b.addEventListener('click', function () { taskModal(state.config.tasks[Number(b.dataset.editTask)]); }); });
    app.querySelectorAll('[data-delete-task]').forEach(function (b) {
      b.addEventListener('click', function () {
        const task = state.config.tasks[Number(b.dataset.deleteTask)];
        openModal('Delete task', '<p>Delete <strong>' + esc(task.title) + '</strong> for this semester and campus? Pages the teams already wrote stay on their sites.</p>' +
          '<div class="modal-actions"><button class="button" data-close>Cancel</button><button class="button primary" id="confirm-delete">Delete</button></div>');
        document.getElementById('confirm-delete').addEventListener('click', function () { state.config.tasks.splice(state.config.tasks.indexOf(task), 1); closeModal(); render(); });
      });
    });
  }

  function toInput(value) { return value ? String(value).replace(' ', 'T') : ''; }
  function fromInput(value) { return value ? value.replace('T', ' ') : ''; }

  function taskModal(task) {
    const isNew = !task;
    const t = task || { title: '', section: 'milestones', file: '', id: '', opens: '', due: '', late: false, lock_after_due: true, late_until: '', status: 'auto', instructions: '' };
    openModal(isNew ? 'Add task' : 'Edit task',
      '<label class="field"><span>Title</span><input type="text" id="tk-title" value="' + esc(t.title) + '" placeholder="Endorser and message decision"></label>' +
      '<div class="row2"><label class="field"><span>Section</span><select id="tk-section">' + SECTIONS.filter(function (s) { return s[0] !== 'feedback'; }).map(function (s) {
        return '<option value="' + s[0] + '"' + (s[0] === t.section ? ' selected' : '') + '>' + s[1] + '</option>'; }).join('') + '</select></label>' +
      '<label class="field"><span>Page</span><input type="text" id="tk-file" value="' + esc(t.file) + '" placeholder="week09.md"' + (isNew ? '' : ' readonly') + '>' +
      '<div class="hint">' + (isNew ? 'For a weekly milestone use week and two digits, for example week09.md.' : 'The page cannot change after the task exists.') + '</div></label></div>' +
      '<div class="row2"><label class="field"><span>Opens</span><input type="datetime-local" id="tk-opens" value="' + esc(toInput(t.opens)) + '"></label>' +
      '<label class="field"><span>Due</span><input type="datetime-local" id="tk-due" value="' + esc(toInput(t.due)) + '"></label></div>' +
      '<label class="check"><input type="checkbox" id="tk-late"' + (lateOn(t) ? ' checked' : '') + '> Accept late work after the deadline. Changes after the deadline are marked late.</label>' +
      '<label class="field"><span>Late work accepted until (optional)</span><input type="datetime-local" id="tk-until" value="' + esc(toInput(t.late_until)) + '">' +
      '<div class="hint">Leave empty to accept late work until you close the task.</div></label>' +
      '<label class="field"><span>Instructions shown to students</span><textarea id="tk-instructions">' + esc(t.instructions) + '</textarea></label>' +
      '<div class="modal-actions"><button class="button" data-close>Cancel</button><button class="button primary" id="tk-save">' + (isNew ? 'Add task' : 'Done') + '</button></div>');
    const section = document.getElementById('tk-section'), file = document.getElementById('tk-file');
    function suggest() {
      if (!isNew || file.dataset.touched) return;
      const fixed = { brief: 'brief.md', pitch: 'deck.md', home: 'home.md', decisions: 'decisions.md', evidence: 'evidence.md', 'ai-log': 'ai-log.md', meetings: 'meetings.md' }[section.value];
      if (fixed) file.value = fixed;
      else if (!/^week\d+\.md$/.test(file.value)) file.value = '';
    }
    section.addEventListener('change', suggest); suggest();
    file.addEventListener('input', function () { file.dataset.touched = '1'; });
    document.getElementById('tk-save').addEventListener('click', function () {
      const c = splitCohort(state.cohort);
      const title = document.getElementById('tk-title').value.trim();
      let page = file.value.trim().toLowerCase();
      if (page && !/\.md$/.test(page)) page += '.md';
      if (!title) { toast('Enter a title.', true); return; }
      if (!/^[a-z0-9][a-z0-9-]*\.md$/.test(page)) { toast('Enter a page name such as week09.md.', true); return; }
      const opens = fromInput(document.getElementById('tk-opens').value), due = fromInput(document.getElementById('tk-due').value);
      if (opens && due && due <= opens) { toast('The due time must be after the open time.', true); return; }
      const id = isNew ? page.replace(/\.md$/, '') : t.id;
      if (isNew && state.config.tasks.some(function (o) { return o.id === id && inCohort(o); })) { toast('A task for that page already exists here. Edit it instead.', true); return; }
      const late = document.getElementById('tk-late').checked;
      const until = late ? fromInput(document.getElementById('tk-until').value) : '';
      if (until && due && until <= due) { toast('The late deadline must be after the due time.', true); return; }
      const values = { title: title, section: section.value, file: page, opens: opens, due: due, late: late, lock_after_due: !late, late_until: until,
        instructions: document.getElementById('tk-instructions').value.trim() };
      if (isNew) state.config.tasks.push(Object.assign({ id: id, semester: c.semester, campus: c.campus, status: 'auto' }, values));
      else Object.assign(task, values);
      closeModal(); render();
    });
  }

  function copyTasksModal() {
    const others = allCohorts().filter(function (k) { return k !== state.cohort; });
    if (!others.length) { toast('There is no other semester or campus to copy from yet.', true); return; }
    openModal('Copy tasks', '<p class="muted">Copies every task from the semester and campus you choose. Tasks that already exist here are skipped. Check the dates after copying.</p>' +
      '<label class="field"><span>Copy from</span><select id="ct-from">' + others.map(function (k) { const c = splitCohort(k); return '<option value="' + esc(k) + '">' + esc(c.semester + ', ' + c.campus) + '</option>'; }).join('') + '</select></label>' +
      '<div class="modal-actions"><button class="button" data-close>Cancel</button><button class="button primary" id="ct-go">Copy</button></div>');
    document.getElementById('ct-go').addEventListener('click', function () {
      const added = copyTasks(document.getElementById('ct-from').value, state.cohort);
      closeModal(); render(); toast(added + ' task' + (added === 1 ? '' : 's') + ' copied.');
    });
  }

  // ---------- sections ----------

  function sectionsView() {
    const c = splitCohort(state.cohort);
    const values = state.config.sections[state.cohort] || {};
    const teams = cohortTeams();
    let html = '<h1>Sections</h1><p class="lead">All nine sections always appear in the menu of every team site in ' + esc(c.semester + ', ' + c.campus) + '. ' +
      'Open means students can edit. Read only means they can see it but not change it. Closed means it shows a lock and its content is hidden.</p>' +
      '<div class="table-wrap"><table><thead><tr><th>Section</th><th>Every team here</th></tr></thead><tbody>';
    SECTIONS.forEach(function (s) {
      const current = values[s[0]] || 'open';
      html += '<tr><td>' + esc(s[1]) + '</td><td><div class="seg" data-section="' + s[0] + '">' + ['open', 'readonly', 'closed'].map(function (v) {
        return '<button type="button" data-value="' + v + '" class="' + (current === v ? 'on ' + v : '') + '">' + SECTION_STATE_LABEL[v] + '</button>';
      }).join('') + '</div></td></tr>';
    });
    html += '</tbody></table></div><h2>Exceptions for one team</h2><p class="muted">For example, keep the brief open for a team that needs more time.</p>';
    const rows = [];
    teams.forEach(function (t) {
      Object.keys(state.config.section_overrides[t.repo] || {}).forEach(function (sid) { rows.push([t, sid, state.config.section_overrides[t.repo][sid]]); });
    });
    if (rows.length) {
      html += '<div class="table-wrap"><table><tbody>' + rows.map(function (r) {
        return '<tr><td>' + esc(r[0].name) + '</td><td>' + esc((SECTIONS.find(function (s) { return s[0] === r[1]; }) || [r[1], r[1]])[1]) + '</td><td>' + esc(SECTION_STATE_LABEL[r[2]]) +
          '</td><td><button class="button small" data-remove-override="' + esc(r[0].repo + '|' + r[1]) + '">Remove</button></td></tr>';
      }).join('') + '</tbody></table></div>';
    }
    if (teams.length) {
      html += '<div class="toolbar" style="margin-top:10px"><select id="ov-team">' + teams.map(function (t) { return '<option value="' + esc(t.repo) + '">' + esc(t.name) + '</option>'; }).join('') + '</select>' +
        '<select id="ov-section">' + SECTIONS.map(function (s) { return '<option value="' + s[0] + '">' + s[1] + '</option>'; }).join('') + '</select>' +
        '<select id="ov-state">' + ['open', 'readonly', 'closed'].map(function (v) { return '<option value="' + v + '">' + SECTION_STATE_LABEL[v] + '</option>'; }).join('') + '</select>' +
        '<button class="button" id="ov-add">Add exception</button></div>';
    } else html += '<p class="muted">Add a team first.</p>';
    return html;
  }

  function wireSections() {
    app.querySelectorAll('.seg[data-section] button').forEach(function (b) {
      b.addEventListener('click', function () {
        state.config.sections[state.cohort] = state.config.sections[state.cohort] || {};
        state.config.sections[state.cohort][b.parentNode.dataset.section] = b.dataset.value;
        render();
      });
    });
    app.querySelectorAll('[data-remove-override]').forEach(function (b) {
      b.addEventListener('click', function () {
        const parts = b.dataset.removeOverride.split('|');
        delete state.config.section_overrides[parts[0]][parts[1]];
        if (!Object.keys(state.config.section_overrides[parts[0]]).length) delete state.config.section_overrides[parts[0]];
        render();
      });
    });
    const add = document.getElementById('ov-add');
    if (add) add.addEventListener('click', function () {
      const repo = document.getElementById('ov-team').value;
      state.config.section_overrides[repo] = state.config.section_overrides[repo] || {};
      state.config.section_overrides[repo][document.getElementById('ov-section').value] = document.getElementById('ov-state').value;
      render();
    });
  }

  // ---------- overview ----------

  function waitingChanges() {
    const list = [];
    ((state.status && state.status.teams) || []).forEach(function (t) {
      (t.waiting || []).forEach(function (p) { list.push(Object.assign({ team: t.name, repo: t.repo }, p)); });
    });
    return list;
  }

  function overviewView() {
    const status = state.status;
    const teams = cohortTeams();
    const byRepo = {};
    ((status && status.teams) || []).forEach(function (t) { byRepo[t.repo] = t; });
    const waiting = waitingChanges().filter(function (w) { return teams.some(function (t) { return t.repo === w.repo; }); });
    let html = '<h1>Overview</h1><div class="toolbar"><button class="button" id="run-sync">Run the sync now</button><button class="button" id="reload">Refresh</button>' +
      '<span class="muted">Status updated ' + esc(timeAgo(status && status.updated)) + '</span></div>';
    if (status && status.problems && status.problems.length) {
      html += '<div class="notice bad"><strong>The last sync reported problems.</strong><ul>' + status.problems.map(function (p) { return '<li>' + esc(p) + '</li>'; }).join('') + '</ul></div>';
    }
    if (!state.settings.auth_url) {
      html += '<div class="notice warn">Sign-in on the team sites is not set up yet, so students cannot edit or comment. Follow the sign-in steps in the README, then paste the helper address under Course settings.</div>';
    }
    html += '<h2>Changes waiting for your approval</h2>';
    html += waiting.length ? '<div class="table-wrap"><table><thead><tr><th>Team</th><th>Change</th><th>By</th><th></th></tr></thead><tbody>' + waiting.map(function (w) {
      return '<tr><td>' + esc(w.team) + '</td><td>' + esc(String(w.title).replace(/ \([a-z0-9-]+\.md\)$/, '')) + '</td><td>@' + esc(w.author) + '</td>' +
        '<td><button class="button small primary" data-review="' + esc(w.repo + '#' + w.number) + '">Review</button></td></tr>';
    }).join('') + '</tbody></table></div><p class="muted">These are edits to locked pages. Click Review to see exactly what changed, then approve or reject it.</p>' : '<p class="muted">Nothing is waiting.</p>';
    html += '<h2>Teams</h2>';
    if (!teams.length) return html + '<p class="muted">No teams in this semester and campus yet.</p>';
    html += '<div class="cards">' + teams.map(function (team) {
      const t = byRepo[team.repo] || {};
      return '<div class="panel"><h3>' + esc(team.name) + '</h3><div class="stat">' + esc(team.brand) + (team.status === 'archived' ? ', archived' : '') + '</div><ul>' +
        '<li><a href="https://' + esc(org().toLowerCase()) + '.github.io/?team=' + esc(team.repo) + '#home" target="_blank" rel="noopener noreferrer">Team site</a></li>' +
        '<li>' + ((t.members || []).length) + ' joined' + ((t.members || []).length ? ': ' + t.members.map(function (u) { return '@' + esc(u); }).join(', ') : '') + '</li>' +
        '<li>' + (t.open_threads || 0) + ' open comment threads</li>' +
        '<li>Last change ' + (t.last_change ? esc(timeAgo(t.last_change.date)) + ' by @' + esc(t.last_change.who) : 'none yet') + '</li>' +
        '<li>Frozen copies: ' + ((t.snapshots || []).length ? esc(t.snapshots.join(', ')) : 'none yet') + '</li>' +
        ((t.late || []).length ? '<li class="late-list">Late: ' + t.late.map(function (l) {
          const task = cohortTasks().find(function (x) { return x.id === l.task; });
          return esc(task ? task.title : l.task) + ' (' + esc(localText(l.last)) + ')';
        }).join(', ') + '</li>' : '') +
        ((t.errors || []).length ? '<li style="color:#a3002a">' + esc(t.errors.join(' ')) + '</li>' : '') +
        (!byRepo[team.repo] ? '<li class="muted">Created at the next sync.</li>' : '') + '</ul></div>';
    }).join('') + '</div>';
    return html;
  }

  function diffLines(patch) {
    return String(patch || '').split('\n').filter(function (l) { return /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l) && !/^[+-]\s*\|[\s:|-]+\|\s*$/.test(l); }).map(function (l) {
      const add = l.charAt(0) === '+';
      return '<div class="diff-line ' + (add ? 'diff-add' : 'diff-del') + '"><span class="diff-sign">' + (add ? 'Added' : 'Removed') + '</span><span>' +
        esc(l.slice(1).replace(/<br>/g, ' / ').replace(/^\s*\|\s*|\s*\|\s*$/g, '').replace(/\s*\|\s*/g, '  |  ')) + '</span></div>';
    }).join('') || '<p class="muted">No text changed.</p>';
  }

  function reviewModal(key) {
    const parts = key.split('#');
    const repo = parts[0], number = parts[1];
    const item = waitingChanges().find(function (w) { return w.repo === repo && String(w.number) === number; }) || {};
    openModal('Review a change', '<p class="muted">Loading the change...</p>');
    Promise.all([
      gh('GET', '/repos/' + org() + '/' + repo + '/pulls/' + number),
      gh('GET', '/repos/' + org() + '/' + repo + '/pulls/' + number + '/files')
    ]).then(function (res) {
      const pull = res[0].data, files = res[1].data || [];
      if (res[0].status !== 200) throw new Error('This change could not be loaded.');
      if (pull.state !== 'open') { modalBody.innerHTML = '<p>This change was already ' + (pull.merged ? 'approved' : 'closed') + '.</p>'; return; }
      modalBody.innerHTML = '<p><strong>' + esc(item.team || repo) + '</strong>, by @' + esc(pull.user.login) + ', ' + esc(new Date(pull.created_at).toLocaleString()) + '</p>' +
        files.map(function (f) {
          return '<h3>' + esc(f.filename) + '</h3>' + (/\.md$/.test(f.filename) ? diffLines(f.patch) : '<p class="muted">File ' + esc(f.status) + '.</p>');
        }).join('') +
        '<label class="field"><span>Note to the team (optional)</span><textarea id="review-note" rows="2"></textarea></label>' +
        '<div class="modal-actions"><button class="button" data-close>Cancel</button><button class="button danger" id="review-reject">Reject</button>' +
        '<button class="button primary" id="review-approve">Approve and save</button></div>';
      modalBody.querySelectorAll('[data-close]').forEach(function (b) { b.addEventListener('click', closeModal); });
      const base = '/repos/' + org() + '/' + repo;
      const branch = pull.head && pull.head.ref;
      function finish(message) {
        if (branch && branch.indexOf('site/') === 0) gh('DELETE', base + '/git/refs/heads/' + encodeURIComponent(branch).replace(/%2F/g, '/'));
        ((state.status && state.status.teams) || []).forEach(function (t) { if (t.repo === repo) t.waiting = (t.waiting || []).filter(function (w) { return String(w.number) !== number; }); });
        closeModal(); render(); toast(message);
      }
      function note() { const n = document.getElementById('review-note').value.trim(); return n ? gh('POST', base + '/issues/' + number + '/comments', { body: n }) : Promise.resolve(); }
      document.getElementById('review-approve').addEventListener('click', function () {
        this.disabled = true; this.textContent = 'Saving...';
        note().then(function () { return gh('POST', base + '/pulls/' + number + '/reviews', { event: 'APPROVE' }); })
          .then(function () { return gh('PUT', base + '/pulls/' + number + '/merge', { merge_method: 'squash' }); })
          .then(function (r) {
            if (r.status !== 200) throw new Error(r.data && r.data.message ? 'GitHub did not save it: ' + r.data.message : 'GitHub did not save it.');
            finish('Approved. The team site shows it within a minute.');
          }).catch(function (e) { toast(e.message, true); document.getElementById('review-approve').disabled = false; });
      });
      document.getElementById('review-reject').addEventListener('click', function () {
        this.disabled = true;
        note().then(function () { return gh('PATCH', base + '/pulls/' + number, { state: 'closed' }); })
          .then(function () { finish('Rejected. The page stays as it was.'); })
          .catch(function (e) { toast(e.message, true); });
      });
    }).catch(function (e) { modalBody.innerHTML = '<p>' + esc(e.message) + '</p>'; });
  }

  // ---------- course settings ----------

  const ZONES = [['America/New_York', 'Eastern'], ['America/Chicago', 'Central'], ['America/Denver', 'Mountain'], ['America/Phoenix', 'Arizona'], ['America/Los_Angeles', 'Pacific']];
  function zoneLabel() { const z = ZONES.find(function (x) { return x[0] === state.settings.timezone; }); return z ? z[1] : (state.settings.timezone || 'Eastern'); }

  function settingsView() {
    const st = state.settings;
    return '<h1>Course settings</h1><p class="lead">These apply to every semester, campus, and team site. Change them here when the course moves to another school.</p>' +
      '<div class="settings-form">' +
      '<label class="field"><span>Course title shown on the sites</span><input type="text" id="st-title" value="' + esc(st.course_title || '') + '"></label>' +
      '<label class="field"><span>Your name shown on the sites</span><input type="text" id="st-display" value="' + esc(st.instructor_display || '') + '"><div class="hint">Students see this next to your comments, for example Prof. Kim.</div></label>' +
      '<div class="row2"><label class="field"><span>Student email domain</span><input type="text" id="st-domain" value="' + esc(st.email_domain || '') + '"><div class="hint">Used to make emails from the IDs in a Canvas export, for example tamu.edu.</div></label>' +
      '<label class="field"><span>Time zone for all task times</span><select id="st-zone">' + ZONES.map(function (z) {
        return '<option value="' + z[0] + '"' + (z[0] === st.timezone ? ' selected' : '') + '>' + z[1] + '</option>'; }).join('') + '</select></label></div>' +
      '<label class="field"><span>Campuses, separated by commas</span><input type="text" id="st-campuses" value="' + esc((st.campuses || []).join(', ')) + '"></label>' +
      '<div class="row2"><label class="field"><span>Site color</span><input type="color" id="st-color" value="' + esc(st.accent_color || '#cc0033') + '"><div class="hint">Buttons, links, and highlights on every team site and here.</div></label>' +
      '<label class="field"><span>Sign-in helper address</span><input type="url" id="st-auth" placeholder="https://team-sites-sign-in.yourname.workers.dev" value="' + esc(st.auth_url || '') + '">' +
      '<div class="hint">' + (st.auth_url ? 'Students sign in through this address.' : 'Not set up yet. Follow the sign-in steps in the README, then paste the address here.') + '</div></label></div>' +
      '<label class="check"><input type="checkbox" id="st-private"' + (st.private_team_sites ? ' checked' : '') + '> Private team sites. Each team site opens only for its own members and you.</label>' +
      '<div class="hint">Needs the GitHub Team plan, which is free for teachers. Until the organization has it, the sync leaves team sites public and says so on the Overview. Students always use one address: <a href="https://' + esc(org().toLowerCase()) + '.github.io/" target="_blank" rel="noopener noreferrer">' + esc(org().toLowerCase()) + '.github.io</a>.</div>' +
      '<p><button class="button primary" id="st-save">Save settings</button></p></div>';
  }

  function wireSettings() {
    document.getElementById('st-save').addEventListener('click', function () {
      const button = this;
      const auth = document.getElementById('st-auth').value.trim().replace(/\/$/, '');
      if (auth && !/^https:\/\/[a-z0-9.-]+(\/[\w-]*)*$/i.test(auth)) { toast('Enter the full sign-in address, starting with https://', true); return; }
      const campuses = document.getElementById('st-campuses').value.split(',').map(function (c) { return c.trim(); }).filter(Boolean);
      if (!campuses.length) { toast('List at least one campus.', true); return; }
      const changes = {
        course_title: document.getElementById('st-title').value.trim() || 'Introduction to Advertising',
        instructor_display: document.getElementById('st-display').value.trim() || state.settings.instructor_username,
        email_domain: document.getElementById('st-domain').value.trim().replace(/^@/, '').toLowerCase(),
        timezone: document.getElementById('st-zone').value,
        campuses: campuses,
        accent_color: document.getElementById('st-color').value,
        auth_url: auth,
        private_team_sites: document.getElementById('st-private').checked
      };
      button.disabled = true; button.textContent = 'Saving...';
      readJson(adminRepo(), 'settings.json', null).then(function (res) {
        if (!res.data) throw new Error('Could not read settings.json.');
        return writeJson(adminRepo(), 'settings.json', Object.assign(res.data, changes), res.sha, 'Update course settings (dashboard)');
      }).then(function () {
        Object.assign(state.settings, changes);
        applyColor();
        state.waitingForSync = true;
        setTimeout(refreshRun, 5000);
        render();
        toast('Saved. The sync passes the changes to every team site in about a minute.');
      }).catch(function (e) { toast(e.message, true); button.disabled = false; button.textContent = 'Save settings'; });
    });
  }

  function applyColor() {
    const color = state.settings && state.settings.accent_color;
    if (!/^#[0-9a-f]{6}$/i.test(color || '')) return;
    const dark = '#' + [1, 3, 5].map(function (i) { return Math.round(parseInt(color.substr(i, 2), 16) * 0.8).toString(16).padStart(2, '0'); }).join('');
    document.documentElement.style.setProperty('--accent', color);
    document.documentElement.style.setProperty('--accent-dark', dark);
  }

  function wireOverview() {
    app.querySelectorAll('[data-review]').forEach(function (b) { b.addEventListener('click', function () { reviewModal(b.dataset.review); }); });
    document.getElementById('run-sync').addEventListener('click', function () {
      state.waitingForSync = true;
      runSync().then(function () { toast('The sync is running. It takes about a minute.'); }).catch(function (e) { toast(e.message, true); });
    });
    document.getElementById('reload').addEventListener('click', function () { reloadStatus().then(refreshRun); });
  }

  // ---------- start ----------

  tabsEl.addEventListener('click', function (e) {
    const b = e.target.closest('.tab');
    if (b) { state.tab = b.dataset.tab; render(); }
  });
  cohortSelect.addEventListener('change', function () { state.cohort = cohortSelect.value; remember('admin-cohort', state.cohort); state.search = ''; render(); });
  document.getElementById('new-cohort').addEventListener('click', newCohortModal);
  document.getElementById('save').addEventListener('click', save);
  document.getElementById('discard').addEventListener('click', discard);
  document.getElementById('modal-close').addEventListener('click', closeModal);
  modalBack.addEventListener('click', function (e) { if (e.target === modalBack) closeModal(); });
  document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && !modalBack.hidden) closeModal(); });
  document.getElementById('sign-out').addEventListener('click', function () {
    if ((dirty().config || dirty().roster) && !window.confirm('Sign out and lose unsaved changes?')) return;
    forgetToken(); state.config = null; signInView('');
  });
  window.addEventListener('beforeunload', function (e) {
    if (state.config && (dirty().config || dirty().roster)) { e.preventDefault(); e.returnValue = ''; }
  });

  fetch('settings.json', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (settings) {
    state.settings = settings;
    applyColor();
    document.getElementById('course-title').textContent = settings.course_title || 'Course';
    let saved = null;
    ['sessionStorage', 'localStorage'].forEach(function (k) { const s = storage(k); try { saved = saved || (s && s.getItem('admin-token')); } catch (e) { /* ignore */ } });
    if (saved) signIn(saved, !!(storage('localStorage') && (function () { try { return storage('localStorage').getItem('admin-token'); } catch (e) { return null; } })()));
    else signInView('');
  }).catch(function () {
    app.innerHTML = '<div class="notice bad">Could not read settings.json.</div>';
  });
})();
