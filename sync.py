#!/usr/bin/env python3
"""Course admin sync.

Reads the course settings in this repository and applies them to every team site:
  settings.json            organization, template, instructor, time zone
  teams.csv                one row per team (one brand, one semester, one campus)
  members.csv              who is on which team, with each student's chosen display name
  sections.csv             the nine sections and whether each is open, readonly, or closed
  section-overrides.csv    exceptions for one semester, one campus, or one team
  tasks.csv                tasks with open and due times

For each active team it will:
  create the team repository from the template if it does not exist yet
  turn on the website, protect the main branch, and protect frozen copies
  invite students listed in members.csv, and remove students marked removed
  write course.json (what the site shows) and CODEOWNERS (what is locked)
  save a frozen copy (tag) when a task deadline passes
  keep a private archive of every comment thread
Finally it writes dashboard.json for the instructor dashboard.

Runs from .github/workflows/sync.yml with the ADMIN_TOKEN secret. Uses only the Python standard library.
"""
import base64
import csv
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone, timedelta
from zoneinfo import ZoneInfo

API = 'https://api.github.com'
HERE = os.path.dirname(os.path.abspath(__file__))
TOKEN = os.environ.get('ADMIN_TOKEN', '').strip()
DRY_RUN = os.environ.get('DRY_RUN', 'false').strip().lower() == 'true'

SECTIONS = [
    ('home', 'Home', 'home.md'),
    ('decisions', 'Decision log', 'decisions.md'),
    ('brief', 'Creative brief', 'brief.md'),
    ('milestones', 'Weekly milestones', 'milestones.md'),
    ('evidence', 'Evidence library', 'evidence.md'),
    ('ai-log', 'AI use log', 'ai-log.md'),
    ('meetings', 'Meeting log', 'meetings.md'),
    ('feedback', 'Feedback', None),
    ('pitch', 'Pitch room', 'deck.md'),
]
SECTION_IDS = [s[0] for s in SECTIONS]
SECTION_STATES = {'open', 'readonly', 'closed'}
SYSTEM_LOCKS = [
    '/CODEOWNERS', '/.github/', '/course.json', '/build_data.py', '/index.html', '/app.js', '/style.css',
    '/present.html', '/marked.umd.js', '/purify.min.js', '/milestone-template.md', '/README.md',
]
SAFE_NAME = re.compile(r'^[a-z0-9][a-z0-9-]*$')
BYPASS_FULL = [
    {'actor_id': 5, 'actor_type': 'RepositoryRole', 'bypass_mode': 'always'},
    {'actor_id': 1, 'actor_type': 'OrganizationAdmin', 'bypass_mode': 'always'},
]
BYPASS_ADMIN_ONLY = [{'actor_id': 5, 'actor_type': 'RepositoryRole', 'bypass_mode': 'always'}]

LOG = []


def log(message):
    print(message)
    LOG.append(message)


# ---------------------------------------------------------------------------
# Reading settings
# ---------------------------------------------------------------------------

def read_csv(name):
    path = os.path.join(HERE, name)
    if not os.path.exists(path):
        return []
    rows = []
    with open(path, newline='', encoding='utf-8-sig') as handle:
        for row in csv.DictReader(handle):
            clean = {(k or '').strip().lower(): (v or '').strip() for k, v in row.items() if k is not None}
            values = list(clean.values())
            if not any(values) or (values and values[0].startswith('#')):
                continue
            rows.append(clean)
    return rows


def read_settings():
    with open(os.path.join(HERE, 'settings.json'), encoding='utf-8') as handle:
        return json.load(handle)


def parse_local(value, zone, end_of_day=False):
    value = (value or '').strip()
    if not value:
        return None
    for pattern in ('%Y-%m-%d %H:%M', '%Y-%m-%d'):
        try:
            moment = datetime.strptime(value, pattern)
        except ValueError:
            continue
        if pattern == '%Y-%m-%d' and end_of_day:
            moment = moment.replace(hour=23, minute=59)
        return moment.replace(tzinfo=zone)
    raise ValueError('Cannot read the date "' + value + '". Use YYYY-MM-DD or YYYY-MM-DD HH:MM.')


def applies(target, team):
    target = (target or '').strip().lower()
    if target in ('', 'all'):
        return True
    keys = {team['repo'].lower(), team['campus'].lower(), team['semester'].lower()}
    return any(part.strip() in keys for part in target.split(';'))


def section_states(section_rows, override_rows, team):
    status = {sid: 'open' for sid in SECTION_IDS}
    titles = {sid: title for sid, title, _ in SECTIONS}
    for row in section_rows:
        sid = row.get('section', '')
        state = row.get('status', 'open').lower()
        if sid in status and state in SECTION_STATES:
            status[sid] = state
            if row.get('title'):
                titles[sid] = row['title']

    def rank(target):
        target = (target or '').strip().lower()
        if target == team['repo'].lower():
            return 3
        if target == team['campus'].lower():
            return 2
        if target == team['semester'].lower():
            return 1
        return 0

    for row in sorted((r for r in override_rows if rank(r.get('applies_to')) > 0), key=lambda r: rank(r.get('applies_to'))):
        sid = row.get('section', '')
        state = row.get('status', '').lower()
        if sid in status and state in SECTION_STATES:
            status[sid] = state
    return [{'id': sid, 'title': titles[sid], 'status': status[sid]} for sid in SECTION_IDS]


def task_states(task_rows, team, sections, now, zone, problems):
    open_sections = {s['id'] for s in sections if s['status'] == 'open'}
    tasks = []
    for row in task_rows:
        if not applies(row.get('applies_to'), team):
            continue
        task_id = row.get('task_id', '').lower()
        if not SAFE_NAME.match(task_id):
            problems.append('Task id "' + task_id + '" must use lowercase letters, numbers, and dashes.')
            continue
        section = row.get('section', 'milestones') or 'milestones'
        if section not in SECTION_IDS:
            problems.append('Task ' + task_id + ' names an unknown section "' + section + '".')
            continue
        file_name = row.get('file') or (task_id + '.md')
        if not re.match(r'^[a-z0-9][a-z0-9-]*\.md$', file_name):
            problems.append('Task ' + task_id + ' has an unusable file name "' + file_name + '".')
            continue
        try:
            opens = parse_local(row.get('opens'), zone)
            due = parse_local(row.get('due'), zone, end_of_day=True)
        except ValueError as error:
            problems.append('Task ' + task_id + ': ' + str(error))
            continue
        override = (row.get('status') or 'auto').lower()
        lock_after_due = (row.get('lock_after_due') or 'yes').lower() != 'no'
        if override == 'open':
            state = 'open'
        elif override == 'closed':
            state = 'closed'
        elif opens and now < opens:
            state = 'upcoming'
        elif due and now > due:
            state = 'closed' if lock_after_due else 'past_due'
        else:
            state = 'open'
        tasks.append({
            'id': task_id,
            'title': row.get('title') or task_id,
            'section': section,
            'file': file_name,
            'opens': opens.strftime('%Y-%m-%d %H:%M') if opens else '',
            'due': due.strftime('%Y-%m-%d %H:%M') if due else '',
            'status': state,
            'editable': state in ('open', 'past_due') and section in open_sections,
            'instructions': row.get('instructions', ''),
            '_due': due,
        })
    return tasks


RULE_SYSTEM_PATTERNS = ['CODEOWNERS', '.github/**', 'course.json', '*.html', '*.js', '*.css', '*.py']
MAX_PATTERNS_PER_REVIEWER = 15


def locked_patterns(sections, tasks):
    """File patterns that need instructor approval. Used by the ruleset that enforces the locks."""
    patterns = list(RULE_SYSTEM_PATTERNS)
    state = {s['id']: s['status'] for s in sections}
    for sid, _, file_name in SECTIONS:
        if state[sid] != 'open':
            if file_name:
                patterns.append(file_name)
            if sid == 'milestones':
                patterns.append('week*.md')
    for task in tasks:
        if not task['editable'] and task['file'] not in patterns:
            if not (task['file'].startswith('week') and 'week*.md' in patterns):
                patterns.append(task['file'])
    unique = []
    for pattern in patterns:
        if pattern not in unique:
            unique.append(pattern)
    return unique


def codeowners_text(sections, tasks, instructor):
    owner = '@' + instructor
    lines = [
        '# Locked files. The course admin sync rewrites this file. Do not edit it by hand.',
        '# A file listed here can change only with the instructor\'s approval.',
    ]
    lines += [path + ' ' + owner for path in SYSTEM_LOCKS]
    state = {s['id']: s['status'] for s in sections}
    lines.append('# Sections that are not open')
    for sid, _, file_name in SECTIONS:
        if state[sid] != 'open':
            if file_name:
                lines.append('/' + file_name + ' ' + owner)
            if sid == 'milestones':
                lines.append('/week*.md ' + owner)
    lines.append('# Tasks that are not open')
    for task in tasks:
        if not task['editable']:
            lines.append('/' + task['file'] + ' ' + owner)
    seen = set()
    unique = []
    for line in lines:
        if line.startswith('#') or line not in seen:
            unique.append(line)
            seen.add(line)
    return '\n'.join(unique) + '\n'


def course_json(settings, team, members, sections, tasks):
    data = {
        'course': {
            'title': settings.get('course_title', 'Introduction to Advertising'),
            'org': settings['org'],
            'timezone': settings.get('timezone', 'America/New_York'),
            'instructor': {'username': settings['instructor_username'], 'display': settings.get('instructor_display', settings['instructor_username'])},
        },
        'team': {k: team[k] for k in ('repo', 'name', 'brand', 'semester', 'campus')},
        'members': [{'username': m['username'], 'display': m['display']} for m in members if m['status'] != 'removed'],
        'sections': sections,
        'tasks': [{k: v for k, v in t.items() if not k.startswith('_')} for t in tasks],
    }
    return json.dumps(data, indent=2) + '\n'


# ---------------------------------------------------------------------------
# GitHub calls
# ---------------------------------------------------------------------------

class ApiError(Exception):
    def __init__(self, method, path, status, detail):
        super().__init__(method + ' ' + path + ' returned ' + str(status) + ': ' + detail)
        self.status = status


def request(method, path, body=None, allow=()):
    url = path if path.startswith('http') else API + path
    data = json.dumps(body).encode('utf-8') if body is not None else None
    req = urllib.request.Request(url, data=data, method=method)
    req.add_header('Authorization', 'Bearer ' + TOKEN)
    req.add_header('Accept', 'application/vnd.github+json')
    req.add_header('X-GitHub-Api-Version', '2022-11-28')
    req.add_header('User-Agent', 'course-admin-sync')
    if data is not None:
        req.add_header('Content-Type', 'application/json')
    try:
        with urllib.request.urlopen(req, timeout=60) as response:
            raw = response.read()
            return response.status, (json.loads(raw.decode('utf-8')) if raw else None)
    except urllib.error.HTTPError as error:
        raw = error.read().decode('utf-8', errors='replace')
        if error.code in allow:
            return error.code, None
        raise ApiError(method, path, error.code, raw[:400])


def get_all(path):
    items = []
    page = 1
    while page <= 30:
        sep = '&' if '?' in path else '?'
        _, batch = request('GET', path + sep + 'per_page=100&page=' + str(page))
        batch = batch or []
        items.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    return items


def change(method, path, body, description):
    """Every write goes through here so a dry run changes nothing."""
    if DRY_RUN:
        log('  [dry run] would ' + description)
        return None
    log('  ' + description)
    return request(method, path, body)[1]


def put_file(org, repo, path, text, message, description):
    status, current = request('GET', '/repos/' + org + '/' + repo + '/contents/' + path + '?ref=main', allow=(404,))
    body = {'message': message, 'content': base64.b64encode(text.encode('utf-8')).decode('ascii'), 'branch': 'main'}
    if status == 200:
        existing = base64.b64decode(current.get('content', '')).decode('utf-8', errors='replace')
        if existing == text:
            return False
        body['sha'] = current['sha']
    change('PUT', '/repos/' + org + '/' + repo + '/contents/' + path, body, description)
    return True


# ---------------------------------------------------------------------------
# Team setup steps
# ---------------------------------------------------------------------------

def main_ruleset(bypass, team_id=None, patterns=None):
    reviewers = []
    if team_id and patterns:
        for start in range(0, len(patterns), MAX_PATTERNS_PER_REVIEWER):
            reviewers.append({
                'minimum_approvals': 1,
                'file_patterns': patterns[start:start + MAX_PATTERNS_PER_REVIEWER],
                'reviewer': {'id': team_id, 'type': 'Team'},
            })
    return {
        'name': 'Protect main',
        'target': 'branch',
        'enforcement': 'active',
        'bypass_actors': bypass,
        'conditions': {'ref_name': {'include': ['~DEFAULT_BRANCH'], 'exclude': []}},
        'rules': [
            {'type': 'deletion'},
            {'type': 'non_fast_forward'},
            {'type': 'pull_request', 'parameters': {
                'required_approving_review_count': 0,
                'dismiss_stale_reviews_on_push': False,
                'require_code_owner_review': False,
                'require_last_push_approval': False,
                'required_review_thread_resolution': False,
                'required_reviewers': reviewers,
            }},
        ],
    }


def tag_ruleset(bypass):
    return {
        'name': 'Protect frozen copies',
        'target': 'tag',
        'enforcement': 'active',
        'bypass_actors': bypass,
        'conditions': {'ref_name': {'include': ['refs/tags/snapshot-*'], 'exclude': []}},
        'rules': [{'type': 'creation'}, {'type': 'update'}, {'type': 'deletion'}],
    }


def ensure_repo(settings, team):
    org = settings['org']
    status, repo = request('GET', '/repos/' + org + '/' + team['repo'], allow=(404,))
    if status == 200:
        return repo, False
    change('POST', '/repos/' + org + '/' + settings['template_repo'] + '/generate', {
        'owner': org,
        'name': team['repo'],
        'description': team['name'] + ' team site, ' + team['campus'] + ', ' + team['semester'],
        'private': False,
        'include_all_branches': False,
    }, 'create ' + team['repo'] + ' from ' + settings['template_repo'])
    if DRY_RUN:
        return None, True
    for _ in range(40):
        time.sleep(3)
        ready, _ = request('GET', '/repos/' + org + '/' + team['repo'] + '/contents/course.json', allow=(404, 409))
        if ready == 200:
            break
    _, repo = request('GET', '/repos/' + org + '/' + team['repo'])
    change('PATCH', '/repos/' + org + '/' + team['repo'], {
        'homepage': 'https://' + org.lower() + '.github.io/' + team['repo'] + '/',
        'has_wiki': False,
        'has_projects': False,
    }, 'set the website link for ' + team['repo'])
    return repo, True


def ensure_pages(org, repo):
    status, pages = request('GET', '/repos/' + org + '/' + repo + '/pages', allow=(404,))
    if status == 404:
        change('POST', '/repos/' + org + '/' + repo + '/pages', {'build_type': 'workflow'}, 'turn on the website')
    elif pages and pages.get('build_type') != 'workflow':
        change('PUT', '/repos/' + org + '/' + repo + '/pages', {'build_type': 'workflow'}, 'publish the website from the workflow')


def reviewer_patterns(ruleset):
    for rule in ruleset.get('rules', []):
        if rule.get('type') == 'pull_request':
            found = []
            for reviewer in (rule.get('parameters') or {}).get('required_reviewers') or []:
                found.extend(reviewer.get('file_patterns') or [])
            return found
    return []


def ensure_rulesets(org, repo, team_id, patterns):
    existing = {r['name']: r['id'] for r in get_all('/repos/' + org + '/' + repo + '/rulesets')}
    for builder in (main_ruleset, tag_ruleset):
        args = (team_id, patterns) if builder is main_ruleset else ()
        name = builder(BYPASS_ADMIN_ONLY, *args)['name']
        if name in existing:
            if builder is main_ruleset:
                _, current = request('GET', '/repos/' + org + '/' + repo + '/rulesets/' + str(existing[name]))
                if reviewer_patterns(current or {}) != patterns:
                    body = builder(current.get('bypass_actors') or BYPASS_FULL, *args)
                    change('PUT', '/repos/' + org + '/' + repo + '/rulesets/' + str(existing[name]), body,
                           'update locked pages in the "' + name + '" rule (' + ', '.join(patterns) + ')')
            continue
        try:
            change('POST', '/repos/' + org + '/' + repo + '/rulesets', builder(BYPASS_FULL, *args), 'add the "' + name + '" rule')
        except ApiError as error:
            if error.status != 422:
                raise
            change('POST', '/repos/' + org + '/' + repo + '/rulesets', builder(BYPASS_ADMIN_ONLY, *args), 'add the "' + name + '" rule (admin bypass only)')


def ensure_reviewer_team(settings):
    """The team whose approval unlocks a locked page. The instructor is its member."""
    org = settings['org']
    slug = settings.get('reviewer_team', 'instructors')
    status, team = request('GET', '/orgs/' + org + '/teams/' + slug, allow=(404,))
    if status == 404:
        team = change('POST', '/orgs/' + org + '/teams', {'name': slug, 'privacy': 'closed',
                      'description': 'Approves changes to locked pages on team sites'}, 'create the ' + slug + ' team')
    return slug, (team or {}).get('id')


def ensure_team_access(org, slug, repo):
    status, _ = request('GET', '/orgs/' + org + '/teams/' + slug + '/repos/' + org + '/' + repo, allow=(404,))
    if status == 404:
        change('PUT', '/orgs/' + org + '/teams/' + slug + '/repos/' + org + '/' + repo, {'permission': 'push'},
               'give the ' + slug + ' team access')


def ensure_interaction_limit(org, repo):
    _, limit = request('GET', '/repos/' + org + '/' + repo + '/interaction-limits', allow=(404,))
    expires = (limit or {}).get('expires_at')
    soon = datetime.now(timezone.utc) + timedelta(days=14)
    if not limit or not expires or datetime.fromisoformat(expires.replace('Z', '+00:00')) < soon:
        change('PUT', '/repos/' + org + '/' + repo + '/interaction-limits',
               {'limit': 'collaborators_only', 'expiry': 'six_months'}, 'limit comments to team members for six months')


def sync_members(org, repo, members, instructor):
    current = {c['login'].lower() for c in get_all('/repos/' + org + '/' + repo + '/collaborators?affiliation=direct')}
    invitations = get_all('/repos/' + org + '/' + repo + '/invitations')
    invited = {i['invitee']['login'].lower(): i['id'] for i in invitations if i.get('invitee')}
    report = []
    listed = set()
    for member in members:
        username = member['username']
        entry = {'username': username, 'display': member['display'], 'status': 'no username yet'}
        if not username:
            report.append(entry)
            continue
        key = username.lower()
        listed.add(key)
        if member['status'] == 'removed':
            if key in current:
                change('DELETE', '/repos/' + org + '/' + repo + '/collaborators/' + username, None, 'remove ' + username)
            if key in invited:
                change('DELETE', '/repos/' + org + '/' + repo + '/invitations/' + str(invited[key]), None, 'cancel the invitation for ' + username)
            entry['status'] = 'removed'
        elif key in current:
            entry['status'] = 'joined'
        elif key in invited:
            entry['status'] = 'invited'
        else:
            try:
                change('PUT', '/repos/' + org + '/' + repo + '/collaborators/' + username, {'permission': 'push'}, 'invite ' + username)
                entry['status'] = 'invited'
            except ApiError as error:
                entry['status'] = 'invite failed (check the username)'
                log('  could not invite ' + username + ': ' + str(error))
        report.append(entry)
    extras = sorted(u for u in current if u not in listed and u != instructor.lower())
    return report, extras


def take_snapshots(org, repo, tasks, now):
    saved = []
    for task in tasks:
        due = task['_due']
        if not due or now <= due:
            continue
        tag = 'snapshot-' + task['id']
        status, _ = request('GET', '/repos/' + org + '/' + repo + '/git/ref/tags/' + tag, allow=(404,))
        if status == 200:
            saved.append(tag)
            continue
        until = due.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        _, commits = request('GET', '/repos/' + org + '/' + repo + '/commits?sha=main&per_page=1&until=' + urllib.parse.quote(until))
        if not commits:
            continue
        change('POST', '/repos/' + org + '/' + repo + '/git/refs', {'ref': 'refs/tags/' + tag, 'sha': commits[0]['sha']},
               'save the frozen copy ' + tag)
        saved.append(tag)
    return saved


def read_threads(org, repo):
    issues = [i for i in get_all('/repos/' + org + '/' + repo + '/issues?state=all') if 'pull_request' not in i]
    comments = get_all('/repos/' + org + '/' + repo + '/issues/comments')
    return issues, comments


def archive_threads(settings, repo, issues, comments):
    records = settings.get('records_repo')
    if not records:
        return
    org = settings['org']
    archive = {
        'repo': repo,
        'threads': [{
            'number': i['number'], 'title': i['title'], 'state': i['state'], 'author': i['user']['login'],
            'created': i['created_at'], 'updated': i['updated_at'], 'body': i.get('body') or '', 'url': i['html_url'],
        } for i in issues],
        'comments': [{
            'issue': c['issue_url'].rstrip('/').split('/')[-1], 'author': c['user']['login'], 'created': c['created_at'],
            'updated': c['updated_at'], 'body': c.get('body') or '', 'url': c['html_url'],
        } for c in comments],
    }
    put_file(org, records, repo + '/comments.json', json.dumps(archive, indent=1) + '\n',
             'Archive comments for ' + repo, 'archive comments for ' + repo)


def ensure_records_repo(settings):
    records = settings.get('records_repo')
    if not records:
        return
    status, _ = request('GET', '/repos/' + settings['org'] + '/' + records, allow=(404,))
    if status == 404:
        change('POST', '/orgs/' + settings['org'] + '/repos', {
            'name': records, 'private': True, 'auto_init': True,
            'description': 'Private archive of every comment thread, kept by the course admin sync.',
        }, 'create the private archive repository ' + records)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def load_teams(problems):
    teams = []
    for row in read_csv('teams.csv'):
        repo = row.get('repo', '').lower()
        if not SAFE_NAME.match(repo):
            problems.append('Team repository name "' + repo + '" must use lowercase letters, numbers, and dashes.')
            continue
        teams.append({
            'repo': repo,
            'semester': row.get('semester', ''),
            'campus': row.get('campus', ''),
            'brand': row.get('brand', ''),
            'name': row.get('team_name') or row.get('brand') or repo,
            'status': (row.get('status') or 'active').lower(),
        })
    return teams


def load_members():
    members = {}
    for row in read_csv('members.csv'):
        repo = row.get('repo', '').lower()
        username = row.get('username', '').lstrip('@')
        members.setdefault(repo, []).append({
            'username': username,
            'display': row.get('display_name') or username,
            'status': (row.get('status') or 'active').lower(),
        })
    return members


def generic_task_states(task_rows, now, zone):
    rows = []
    for row in task_rows:
        try:
            opens = parse_local(row.get('opens'), zone)
            due = parse_local(row.get('due'), zone, end_of_day=True)
        except ValueError:
            continue
        override = (row.get('status') or 'auto').lower()
        lock_after_due = (row.get('lock_after_due') or 'yes').lower() != 'no'
        if override in ('open', 'closed'):
            state = override
        elif opens and now < opens:
            state = 'upcoming'
        elif due and now > due:
            state = 'closed' if lock_after_due else 'past_due'
        else:
            state = 'open'
        rows.append({'id': row.get('task_id', ''), 'title': row.get('title', ''), 'section': row.get('section', ''),
                     'applies_to': row.get('applies_to') or 'all', 'opens': row.get('opens', ''),
                     'due': due.strftime('%Y-%m-%d %H:%M') if due else '', 'status': state})
    return rows


def main():
    settings = read_settings()
    if not TOKEN:
        print('The ADMIN_TOKEN secret is not set yet, so nothing was changed.')
        print('Follow the setup steps in README.md, then run this workflow again.')
        return 0

    zone = ZoneInfo(settings.get('timezone', 'America/New_York'))
    now = datetime.now(zone)
    org = settings['org']
    instructor = settings['instructor_username']
    problems = []
    teams = load_teams(problems)
    members_by_team = load_members()
    section_rows = read_csv('sections.csv')
    override_rows = read_csv('section-overrides.csv')
    task_rows = read_csv('tasks.csv')
    log('Sync started ' + now.strftime('%Y-%m-%d %H:%M %Z') + (' (dry run)' if DRY_RUN else ''))

    try:
        ensure_records_repo(settings)
    except ApiError as error:
        problems.append('Archive repository: ' + str(error))
    team_slug, team_id = None, None
    try:
        team_slug, team_id = ensure_reviewer_team(settings)
    except ApiError as error:
        problems.append('Reviewer team: ' + str(error))

    dashboard_teams = []
    for team in teams:
        log('Team ' + team['repo'])
        members = members_by_team.get(team['repo'], [])
        entry = {**team, 'site': 'https://' + org.lower() + '.github.io/' + team['repo'] + '/',
                 'url': 'https://github.com/' + org + '/' + team['repo'], 'members': [], 'extras': [],
                 'open_threads': 0, 'threads': 0, 'waiting_changes': 0, 'last_change': None, 'snapshots': [], 'errors': []}
        try:
            repo, created = ensure_repo(settings, team)
            if repo is None:
                entry['errors'].append('Would be created on a real run.')
                entry['members'] = [{'username': m['username'], 'display': m['display'], 'status': 'not invited yet'} for m in members]
                dashboard_teams.append(entry)
                continue
            if team['status'] == 'archived':
                if not repo.get('archived'):
                    change('PATCH', '/repos/' + org + '/' + team['repo'], {'archived': True}, 'archive ' + team['repo'] + ' (read only)')
                entry['errors'] = []
                dashboard_teams.append(entry)
                continue
            if repo.get('archived'):
                change('PATCH', '/repos/' + org + '/' + team['repo'], {'archived': False}, 'unarchive ' + team['repo'])

            ensure_pages(org, team['repo'])
            sections = section_states(section_rows, override_rows, team)
            tasks = task_states(task_rows, team, sections, now, zone, problems)
            if team_slug:
                ensure_team_access(org, team_slug, team['repo'])
            ensure_rulesets(org, team['repo'], team_id, locked_patterns(sections, tasks))
            if settings.get('limit_comments_to_team', True):
                ensure_interaction_limit(org, team['repo'])
            entry['members'], entry['extras'] = sync_members(org, team['repo'], members, instructor)
            entry['snapshots'] = take_snapshots(org, team['repo'], tasks, now)
            put_file(org, team['repo'], 'course.json', course_json(settings, team, members, sections, tasks),
                     'Update course settings (sync)', 'update course.json')
            put_file(org, team['repo'], 'CODEOWNERS', codeowners_text(sections, tasks, instructor),
                     'Update locked pages (sync)', 'update CODEOWNERS')
            if created and not DRY_RUN:
                try:
                    request('POST', '/repos/' + org + '/' + team['repo'] + '/actions/workflows/deploy.yml/dispatches', {'ref': 'main'})
                except ApiError as error:
                    log('  could not start the first website build: ' + str(error))

            issues, comments = read_threads(org, team['repo'])
            entry['threads'] = len(issues)
            entry['open_threads'] = sum(1 for i in issues if i['state'] == 'open')
            entry['waiting_changes'] = len(get_all('/repos/' + org + '/' + team['repo'] + '/pulls?state=open'))
            _, latest = request('GET', '/repos/' + org + '/' + team['repo'] + '/commits?sha=main&per_page=1')
            if latest:
                entry['last_change'] = {'date': latest[0]['commit']['committer']['date'],
                                        'who': (latest[0].get('author') or {}).get('login') or latest[0]['commit']['author']['name']}
            archive_threads(settings, team['repo'], issues, comments)
        except ApiError as error:
            entry['errors'].append(str(error))
            log('  problem: ' + str(error))
        dashboard_teams.append(entry)

    dashboard = {
        'org': org,
        'admin_repo': settings.get('admin_repo', 'course-admin'),
        'instructor': {'username': instructor, 'display': settings.get('instructor_display', instructor)},
        'sections': [{'id': sid, 'title': title} for sid, title, _ in SECTIONS],
        'section_defaults': section_rows,
        'section_overrides': override_rows,
        'tasks': generic_task_states(task_rows, now, zone),
        'teams': dashboard_teams,
        'problems': problems,
    }
    previous = None
    try:
        with open(os.path.join(HERE, 'dashboard.json'), encoding='utf-8') as handle:
            previous = json.load(handle)
    except (OSError, ValueError):
        previous = None
    comparable = {k: v for k, v in (previous or {}).items() if k != 'updated'}
    if comparable != dashboard:
        dashboard['updated'] = datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        try:
            put_file(org, settings.get('admin_repo', 'course-admin'), 'dashboard.json', json.dumps(dashboard, indent=1) + '\n',
                     'Update dashboard (sync)', 'update the dashboard')
        except ApiError as error:
            problems.append('Dashboard: ' + str(error))

    for problem in problems:
        log('Problem: ' + problem)
    log('Sync finished.')
    return 1 if any(t['errors'] for t in dashboard_teams if t.get('status') != 'archived' and not DRY_RUN) else 0


if __name__ == '__main__':
    sys.exit(main())
