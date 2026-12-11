#!/usr/bin/env python3
"""Course admin sync.

The dashboard saves your choices in two files, and this script applies them to GitHub:
  config.json      (this repository) teams, section locks for each semester and campus, tasks
  roster.json      (the private course-records repository) students, emails, and team assignments

For each active team it will:
  create the team repository from the template if it does not exist yet
  turn on the website, protect the main branch, and protect frozen copies
  keep a private GitHub team for the team, with write access to its repository only
  invite each assigned student by email, move students who changed teams, and remove dropped students
  write course.json (what the site shows) and CODEOWNERS (what is locked)
  copy updated site files (pages layout, forms, workflows) from the template, never the team's own pages
  save a frozen copy (tag) when a task deadline passes
  keep a private archive of every comment thread
It also keeps the organization locked down, so members can only reach their own team's repository.
Finally it writes status.json and invites.json for the dashboard, both in the private records repository.

Runs from .github/workflows/sync.yml with the ADMIN_TOKEN secret. Uses only the Python standard library.
"""
import base64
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
    '/CODEOWNERS', '/.github/', '/course.json', '/build_data.py', '/index.html', '/app.js', '/github.js', '/editor.js', '/style.css',
    '/present.html', '/marked.umd.js', '/purify.min.js', '/milestone-template.md', '/README.md',
]
RULE_SYSTEM_PATTERNS = ['CODEOWNERS', '.github/**', 'course.json', '*.html', '*.js', '*.css', '*.py', 'README.md', 'milestone-template.md']
MAX_PATTERNS_PER_REVIEWER = 15
TEMPLATE_FILES = {'index.html', 'app.js', 'github.js', 'editor.js', 'style.css', 'present.html', 'marked.umd.js', 'purify.min.js',
                  'build_data.py', 'apply_form.py', 'README.md', 'milestone-template.md'}
TEMPLATE_FOLDERS = ('.github/workflows/', '.github/ISSUE_TEMPLATE/')
# When team sites are private, the course site shows every team, so team repositories keep only their pages.
# These files are removed from them, and only the student guide still comes from the template.
SITE_CODE_FILES = {'index.html', 'app.js', 'github.js', 'editor.js', 'style.css', 'present.html', 'marked.umd.js', 'purify.min.js',
                   'build_data.py', 'apply_form.py', 'milestone-template.md'}
SITE_CODE_FOLDERS = ('.github/workflows/', '.github/ISSUE_TEMPLATE/')
SAFE_NAME = re.compile(r'^[a-z0-9][a-z0-9-]*$')
BYPASS_FULL = [
    {'actor_id': 5, 'actor_type': 'RepositoryRole', 'bypass_mode': 'always'},
    {'actor_id': 1, 'actor_type': 'OrganizationAdmin', 'bypass_mode': 'always'},
]
BYPASS_ADMIN_ONLY = [{'actor_id': 5, 'actor_type': 'RepositoryRole', 'bypass_mode': 'always'}]
ORG_LOCKDOWN = {
    'default_repository_permission': 'none',
    'members_can_create_repositories': False,
    'members_can_create_public_repositories': False,
    'members_can_create_private_repositories': False,
    'members_can_fork_private_repositories': False,
}

LOG = []


def log(message):
    print(message)
    LOG.append(message)


def now_utc_text():
    return datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')


# ---------------------------------------------------------------------------
# Reading settings
# ---------------------------------------------------------------------------

def read_json_file(name, fallback):
    try:
        with open(os.path.join(HERE, name), encoding='utf-8') as handle:
            return json.load(handle)
    except (OSError, ValueError):
        return fallback


def parse_local(value, zone, end_of_day=False):
    value = (value or '').strip().replace('T', ' ')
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
    raise ValueError('Cannot read the date "' + value + '". Use YYYY-MM-DD HH:MM.')


def same(a, b):
    return (a or '').strip().casefold() == (b or '').strip().casefold()


def cohort_key(semester, campus):
    return (semester or '').strip() + '|' + (campus or '').strip()


def section_states(config, team):
    """Cohort settings first, then any exception for this one team."""
    status = {sid: 'open' for sid in SECTION_IDS}
    for key, values in (config.get('sections') or {}).items():
        semester, _, campus = key.partition('|')
        if same(semester, team['semester']) and same(campus, team['campus']):
            for sid, state in (values or {}).items():
                if sid in status and state in SECTION_STATES:
                    status[sid] = state
    for sid, state in ((config.get('section_overrides') or {}).get(team['repo']) or {}).items():
        if sid in status and state in SECTION_STATES:
            status[sid] = state
    return [{'id': sid, 'title': title, 'status': status[sid]} for sid, title, _ in SECTIONS]


def late_accepted(task):
    if 'late' in task:
        return task.get('late') in (True, 'yes', 'true')
    return task.get('lock_after_due', True) in (False, 'no', 'false')


def task_status(task, now, zone):
    """upcoming, open, past_due (deadline passed, late work still accepted), or closed."""
    opens = parse_local(task.get('opens'), zone)
    due = parse_local(task.get('due'), zone, end_of_day=True)
    until = parse_local(task.get('late_until'), zone, end_of_day=True)
    override = (task.get('status') or 'auto').lower()
    if override in ('open', 'closed'):
        state = override
    elif opens and now < opens:
        state = 'upcoming'
    elif due and now > due:
        state = 'past_due' if late_accepted(task) and (not until or now <= until) else 'closed'
    else:
        state = 'open'
    return state, opens, due, until


def task_states(config, team, sections, now, zone, problems):
    """A task belongs to one semester and one campus. It applies to every team in that cohort and no other."""
    open_sections = {s['id'] for s in sections if s['status'] == 'open'}
    tasks = []
    for task in config.get('tasks') or []:
        if not (same(task.get('semester'), team['semester']) and same(task.get('campus'), team['campus'])):
            continue
        task_id = (task.get('id') or '').lower()
        if not SAFE_NAME.match(task_id):
            problems.append('Task id "' + task_id + '" must use lowercase letters, numbers, and dashes.')
            continue
        section = task.get('section') or 'milestones'
        if section not in SECTION_IDS:
            problems.append('Task ' + task_id + ' names an unknown section "' + section + '".')
            continue
        file_name = task.get('file') or (task_id + '.md')
        if not re.match(r'^[a-z0-9][a-z0-9-]*\.md$', file_name):
            problems.append('Task ' + task_id + ' has an unusable page name "' + file_name + '".')
            continue
        try:
            state, opens, due, until = task_status(task, now, zone)
        except ValueError as error:
            problems.append('Task ' + task_id + ': ' + str(error))
            continue
        tasks.append({
            'id': task_id,
            'title': task.get('title') or task_id,
            'section': section,
            'file': file_name,
            'opens': opens.strftime('%Y-%m-%d %H:%M') if opens else '',
            'due': due.strftime('%Y-%m-%d %H:%M') if due else '',
            'late_until': until.strftime('%Y-%m-%d %H:%M') if until else '',
            'opens_at': opens.isoformat() if opens else '',
            'due_at': due.isoformat() if due else '',
            'late': late_accepted(task),
            'status': state,
            'editable': state in ('open', 'past_due') and section in open_sections,
            'instructions': task.get('instructions', ''),
            '_due': due,
        })
    return tasks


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
            'auth_url': settings.get('auth_url', ''),
            'accent_color': settings.get('accent_color', ''),
        },
        'team': {k: team[k] for k in ('repo', 'name', 'brand', 'semester', 'campus')},
        'members': members,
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
            try:
                return error.code, json.loads(raw)
            except ValueError:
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
# Team site rules, website, frozen copies, comment archive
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


def ensure_interaction_limit(org, repo):
    _, limit = request('GET', '/repos/' + org + '/' + repo + '/interaction-limits', allow=(404,))
    expires = (limit or {}).get('expires_at')
    soon = datetime.now(timezone.utc) + timedelta(days=14)
    if not limit or not expires or datetime.fromisoformat(expires.replace('Z', '+00:00')) < soon:
        change('PUT', '/repos/' + org + '/' + repo + '/interaction-limits',
               {'limit': 'collaborators_only', 'expiry': 'six_months'}, 'limit comments to team members for six months')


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


def read_repo_json(org, repo, path, fallback):
    status, data = request('GET', '/repos/' + org + '/' + repo + '/contents/' + path + '?ref=main', allow=(404,))
    if status != 200 or not isinstance(data, dict):
        return fallback
    try:
        return json.loads(base64.b64decode(data.get('content', '')).decode('utf-8'))
    except ValueError:
        return fallback


# ---------------------------------------------------------------------------
# Organization and team setup
# ---------------------------------------------------------------------------

def late_changes(org, repo, tasks, now):
    """Pages changed after their deadline. Grading uses the frozen copy at the deadline, so this only marks lateness."""
    late = []
    for task in tasks:
        due = task.get('_due')
        if not due or now <= due:
            continue
        since = due.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
        commits = get_all('/repos/' + org + '/' + repo + '/commits?sha=main&path=' + urllib.parse.quote(task['file']) + '&since=' + since)
        real = [c for c in commits if not c['commit']['message'].split('\n')[0].endswith('(sync)')]
        if real:
            late.append({'task': task['id'], 'last': real[0]['commit']['author']['date'],
                         'who': (real[0].get('author') or {}).get('login') or real[0]['commit']['author']['name'], 'changes': len(real)})
    return late


def course_site_url(org, repo=None):
    """The one address students use. A team's pages open at ?team=<repository>."""
    return 'https://' + org.lower() + '.github.io/' + ('?team=' + repo if repo else '')


def private_mode(settings, problems):
    """Team sites become private only on a plan where locks still work in private repositories."""
    if not settings.get('private_team_sites'):
        return False
    _, info = request('GET', '/orgs/' + settings['org'])
    plan = (((info or {}).get('plan')) or {}).get('name', '')
    if plan in ('', 'free'):
        problems.append('Private team sites are turned on, but the organization is on the free plan, where locks do not work in '
                        'private repositories. Team sites stay public until the organization moves to GitHub Team, which is free for teachers.')
        return False
    return True


def ensure_site_settings(settings):
    """Keeps site.json in the course site repository in step with the course settings."""
    org = settings['org']
    repo = settings.get('site_repo') or org.lower() + '.github.io'
    status, _ = request('GET', '/repos/' + org + '/' + repo, allow=(404,))
    if status == 404:
        return
    data = {
        'org': org,
        'course_title': settings.get('course_title', 'Introduction to Advertising'),
        'instructor': settings['instructor_username'],
        'instructor_display': settings.get('instructor_display', settings['instructor_username']),
        'auth_url': settings.get('auth_url', ''),
        'accent_color': settings.get('accent_color', ''),
        'template_repo': settings['template_repo'],
        'admin_repo': settings.get('admin_repo', 'course-admin'),
        'records_repo': settings.get('records_repo', 'course-records'),
        'site_repo': repo,
    }
    put_file(org, repo, 'site.json', json.dumps(data, indent=2) + '\n', 'Update course settings (sync)', 'update site.json on the course site')


def ensure_private(org, repo):
    """A private team site: the repository is private, and its old public website is taken down."""
    if not repo.get('private'):
        change('PATCH', '/repos/' + org + '/' + repo['name'], {'private': True}, 'make ' + repo['name'] + ' private')
    status, _ = request('GET', '/repos/' + org + '/' + repo['name'] + '/pages', allow=(404,))
    if status == 200:
        change('DELETE', '/repos/' + org + '/' + repo['name'] + '/pages', None, 'take down the old public website of ' + repo['name'])


def strip_site_code(org, template, repo, template_tree):
    """Removes site code and workflows from a private team repository. Team pages are never touched."""
    team_tree = file_tree(org, repo)
    sha = template_tree.get('README.md')
    if sha and team_tree.get('README.md') != sha:
        _, blob = request('GET', '/repos/' + org + '/' + template + '/git/blobs/' + sha)
        body = {'message': 'Update README.md from the template (sync)', 'content': blob['content'].replace('\n', ''), 'branch': 'main'}
        if 'README.md' in team_tree:
            body['sha'] = team_tree['README.md']
        change('PUT', '/repos/' + org + '/' + repo + '/contents/README.md', body, 'update README.md from the template')
    for path, blob_sha in sorted(team_tree.items()):
        if path in SITE_CODE_FILES or path.startswith(SITE_CODE_FOLDERS):
            change('DELETE', '/repos/' + org + '/' + repo + '/contents/' + path,
                   {'message': 'Remove ' + path + ', the course site shows this team now (sync)', 'sha': blob_sha, 'branch': 'main'}, 'remove ' + path)


def ensure_repo(settings, team, private=False):
    org = settings['org']
    status, repo = request('GET', '/repos/' + org + '/' + team['repo'], allow=(404,))
    if status == 200:
        return repo, False
    change('POST', '/repos/' + org + '/' + settings['template_repo'] + '/generate', {
        'owner': org,
        'name': team['repo'],
        'description': team['name'] + ' team site, ' + team['campus'] + ', ' + team['semester'],
        'private': bool(private),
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
        'homepage': course_site_url(org, team['repo']),
        'has_wiki': False,
        'has_projects': False,
    }, 'set the website link for ' + team['repo'])
    return repo, True


def ensure_org_lockdown(org):
    """Members of the organization can reach only the repositories their team is given."""
    _, current = request('GET', '/orgs/' + org)
    wanted = {k: v for k, v in ORG_LOCKDOWN.items() if k in (current or {}) and current.get(k) != v}
    if wanted:
        change('PATCH', '/orgs/' + org, wanted, 'lock down organization settings (' + ', '.join(sorted(wanted)) + ')')


def ensure_team(org, slug, description, privacy):
    status, team = request('GET', '/orgs/' + org + '/teams/' + slug, allow=(404,))
    if status == 404:
        team = change('POST', '/orgs/' + org + '/teams', {'name': slug, 'privacy': privacy, 'description': description},
                      'create the GitHub team ' + slug)
    return (team or {}).get('id')


def ensure_team_access(org, slug, repo):
    status, _ = request('GET', '/orgs/' + org + '/teams/' + slug + '/repos/' + org + '/' + repo, allow=(404,))
    if status == 404:
        change('PUT', '/orgs/' + org + '/teams/' + slug + '/repos/' + org + '/' + repo, {'permission': 'push'},
               'give the ' + slug + ' team write access to ' + repo)


def ensure_records_repo(settings):
    records = settings.get('records_repo')
    if not records:
        return
    status, _ = request('GET', '/repos/' + settings['org'] + '/' + records, allow=(404,))
    if status == 404:
        change('POST', '/orgs/' + settings['org'] + '/repos', {
            'name': records, 'private': True, 'auto_init': True,
            'description': 'Private course records: roster, invitations, and an archive of every comment thread.',
        }, 'create the private records repository ' + records)


def file_tree(org, repo):
    status, data = request('GET', '/repos/' + org + '/' + repo + '/git/trees/main?recursive=1', allow=(404, 409))
    if status != 200 or not isinstance(data, dict):
        return {}
    return {item['path']: item['sha'] for item in data.get('tree', []) if item.get('type') == 'blob'}


def update_site_files(org, template, repo, template_tree):
    """Copies site files that changed in the template and removes site files the template no longer has.

    Team pages (the .md files and images) are never touched.
    """
    team_tree = file_tree(org, repo)
    system = lambda path: path in TEMPLATE_FILES or path.startswith(TEMPLATE_FOLDERS)
    for path, sha in sorted(template_tree.items()):
        if not system(path) or team_tree.get(path) == sha:
            continue
        _, blob = request('GET', '/repos/' + org + '/' + template + '/git/blobs/' + sha)
        body = {'message': 'Update ' + path + ' from the template (sync)', 'content': blob['content'].replace('\n', ''), 'branch': 'main'}
        if path in team_tree:
            body['sha'] = team_tree[path]
        change('PUT', '/repos/' + org + '/' + repo + '/contents/' + path, body, 'update ' + path + ' from the template')
    if 'index.html' not in template_tree or 'app.js' not in template_tree:
        return
    for path, sha in sorted(team_tree.items()):
        if system(path) and path not in template_tree:
            change('DELETE', '/repos/' + org + '/' + repo + '/contents/' + path,
                   {'message': 'Remove ' + path + ', no longer used (sync)', 'sha': sha, 'branch': 'main'}, 'remove ' + path)


# ---------------------------------------------------------------------------
# Students
# ---------------------------------------------------------------------------

def sync_students(settings, teams, team_ids, roster, invites, problems):
    """Invites assigned students by email (or by username), moves and removes students, and links usernames.

    Returns the active members of each team, by repository.
    """
    org = settings['org']
    instructor = settings['instructor_username'].lower()
    staff = {instructor} | {u.lower() for u in settings.get('staff_usernames', [])}
    active_repos = {t['repo'] for t in teams if t['status'] == 'active'}
    records = invites.setdefault('students', {})

    members = {}
    team_pending = {}
    for repo in active_repos:
        if not team_ids.get(repo):
            continue
        members[repo] = {m['login'].lower(): m['login'] for m in get_all('/orgs/' + org + '/teams/' + repo + '/members?role=all')}
        team_pending[repo] = get_all('/orgs/' + org + '/teams/' + repo + '/invitations')
    org_pending = get_all('/orgs/' + org + '/invitations')
    pending_by_email = {(i.get('email') or '').lower(): i for i in org_pending if i.get('email')}
    pending_by_login = {(i.get('login') or '').lower(): i for i in org_pending if i.get('login')}
    failed_by_email = {}
    for item in get_all('/orgs/' + org + '/failed_invitations'):
        if item.get('email'):
            failed_by_email[item['email'].lower()] = item

    linked = {}
    for student in roster.get('students', []):
        username = (student.get('username') or records.get(student['id'], {}).get('username') or '').lstrip('@')
        if username:
            linked[username.lower()] = student

    invite_limit_hit = False
    accepted_unlinked = {}
    for student in roster.get('students', []):
        sid = student['id']
        record = records.setdefault(sid, {})
        repo = student.get('team') or ''
        email = (student.get('email') or '').strip().lower()
        username = (student.get('username') or record.get('username') or '').lstrip('@')
        removed = student.get('status') == 'removed'

        if removed or repo not in active_repos:
            pending = pending_by_email.get(email) or pending_by_login.get(username.lower())
            if pending and removed:
                change('DELETE', '/orgs/' + org + '/invitations/' + str(pending['id']), None, 'cancel the invitation for a removed student')
            record.update({'state': 'removed' if removed else 'no_team', 'team': repo})
            continue

        if username:
            record['username'] = username
            if username.lower() in members.get(repo, {}):
                record.update({'state': 'joined', 'team': repo, 'detail': ''})
                continue
            status, membership = request('GET', '/orgs/' + org + '/teams/' + repo + '/memberships/' + username, allow=(404,))
            if status == 200 and membership.get('state') == 'pending':
                record.update({'state': 'invited', 'team': repo})
                continue
            try:
                result = change('PUT', '/orgs/' + org + '/teams/' + repo + '/memberships/' + username, {'role': 'member'},
                                'add @' + username + ' to ' + repo)
                state = (result or {}).get('state', 'pending')
                record.update({'state': 'joined' if state == 'active' else 'invited', 'team': repo, 'invited_at': now_utc_text(), 'detail': ''})
            except ApiError as error:
                record.update({'state': 'bad_username', 'team': repo, 'detail': 'GitHub could not add this username. Check the spelling.'})
                log('  could not add a username to ' + repo + ': ' + str(error.status))
            continue

        if not email:
            record.update({'state': 'no_contact', 'team': repo})
            continue

        pending = pending_by_email.get(email)
        if pending:
            on_team = any((i.get('email') or '').lower() == email for i in team_pending.get(repo, []))
            if on_team:
                record.update({'state': 'invited', 'team': repo, 'invitation_id': pending['id']})
                continue
            change('DELETE', '/orgs/' + org + '/invitations/' + str(pending['id']), None, 'cancel an invitation to move a student to ' + repo)
        elif record.get('invitation_id') and record.get('team') == repo:
            failed = failed_by_email.get(email)
            resend = student.get('resend_after') and student['resend_after'] > record.get('invited_at', '')
            if failed and failed.get('failed_at', '') >= record.get('invited_at', '') and not resend:
                record.update({'state': 'failed', 'detail': failed.get('failed_reason') or 'The invitation expired.'})
                continue
            if not failed and not resend:
                record['state'] = 'accepted'
                accepted_unlinked.setdefault(repo, []).append(sid)
                continue

        if invite_limit_hit:
            record.update({'state': 'waiting_limit', 'team': repo})
            continue
        try:
            created = change('POST', '/orgs/' + org + '/invitations',
                             {'email': email, 'role': 'direct_member', 'team_ids': [team_ids[repo]]},
                             'invite a student by email to ' + repo)
            record.update({'state': 'invited', 'team': repo, 'invitation_id': (created or {}).get('id'),
                           'invited_at': now_utc_text(), 'detail': ''})
        except ApiError as error:
            text = str(error).lower()
            if 'already a part' in text or 'already a member' in text:
                record.update({'state': 'in_org', 'team': repo, 'detail': 'This email already belongs to a member. Link the GitHub username.'})
            elif 'limit' in text or error.status in (403, 429):
                invite_limit_hit = True
                record.update({'state': 'waiting_limit', 'team': repo, 'detail': 'GitHub limits invitations per day. The next sync tries again.'})
            else:
                record.update({'state': 'failed', 'team': repo, 'detail': 'GitHub refused the invitation. Check the email.'})
                log('  invitation refused: ' + str(error.status))

    # Members who joined through an email invitation: link the username when only one person could be them.
    unmatched = {}
    for repo, logins in members.items():
        unknown = sorted(login for key, login in logins.items() if key not in linked and key not in staff)
        waiting = accepted_unlinked.get(repo, [])
        if len(unknown) == 1 and len(waiting) == 1:
            records[waiting[0]].update({'username': unknown[0], 'state': 'joined', 'detail': ''})
            linked[unknown[0].lower()] = next(s for s in roster['students'] if s['id'] == waiting[0])
            log('  linked a new member of ' + repo + ' to their roster entry')
            unknown = []
        for sid in waiting:
            if records[sid].get('state') == 'accepted':
                records[sid]['detail'] = 'Joined. Choose the matching GitHub username in the dashboard.'
        if unknown:
            unmatched[repo] = unknown

    # Students who moved to another team or were removed leave their old team.
    for repo, logins in members.items():
        for key, login in list(logins.items()):
            student = linked.get(key)
            if not student or key in staff:
                continue
            if student.get('status') == 'removed' or student.get('team') != repo:
                change('DELETE', '/orgs/' + org + '/teams/' + repo + '/memberships/' + login, None, 'remove @' + login + ' from ' + repo)
                logins.pop(key)

    invites['unmatched'] = unmatched
    result = {}
    for repo, logins in members.items():
        result[repo] = [{'username': login, 'display': login} for key, login in sorted(logins.items()) if key not in staff]
    return result


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------

def load_teams(config, problems):
    teams = []
    for row in config.get('teams') or []:
        repo = (row.get('repo') or '').lower()
        if not SAFE_NAME.match(repo):
            problems.append('Team repository name "' + repo + '" must use lowercase letters, numbers, and dashes.')
            continue
        teams.append({
            'repo': repo,
            'semester': row.get('semester', ''),
            'campus': row.get('campus', ''),
            'brand': row.get('brand', ''),
            'name': row.get('name') or row.get('brand') or repo,
            'status': (row.get('status') or 'active').lower(),
        })
    return teams


def main():
    settings = read_json_file('settings.json', {})
    config = read_json_file('config.json', {})
    if not TOKEN:
        print('The ADMIN_TOKEN secret is not set yet, so nothing was changed.')
        print('Follow the setup steps in README.md, then run this workflow again.')
        return 0

    zone = ZoneInfo(settings.get('timezone', 'America/New_York'))
    now = datetime.now(zone)
    org = settings['org']
    records_repo = settings.get('records_repo', 'course-records')
    instructor = settings['instructor_username']
    problems = []
    teams = load_teams(config, problems)
    log('Sync started ' + now.strftime('%Y-%m-%d %H:%M %Z') + (' (dry run)' if DRY_RUN else ''))

    for step, action in (('Organization settings', lambda: ensure_org_lockdown(org)),
                         ('Records repository', lambda: ensure_records_repo(settings)),
                         ('Course site settings', lambda: ensure_site_settings(settings))):
        try:
            action()
        except ApiError as error:
            problems.append(step + ': ' + str(error))
    reviewer_slug = settings.get('reviewer_team', 'instructors')
    reviewer_id = None
    try:
        reviewer_id = ensure_team(org, reviewer_slug, 'Approves changes to locked pages on team sites', 'closed')
    except ApiError as error:
        problems.append('Reviewer team: ' + str(error))

    try:
        private = private_mode(settings, problems)
    except ApiError as error:
        problems.append('Organization plan: ' + str(error))
        private = False

    template_tree = {}
    if settings.get('update_sites_from_template', True):
        try:
            template_tree = file_tree(org, settings['template_repo'])
        except ApiError as error:
            problems.append('Template: ' + str(error))

    status_teams = []
    team_ids = {}
    created_repos = set()
    for team in teams:
        log('Team ' + team['repo'])
        entry = {**team, 'site': course_site_url(org, team['repo']), 'private': private,
                 'url': 'https://github.com/' + org + '/' + team['repo'], 'members': [],
                 'open_threads': 0, 'threads': 0, 'waiting': [], 'last_change': None, 'snapshots': [], 'errors': []}
        status_teams.append(entry)
        try:
            repo, created = ensure_repo(settings, team, private)
            if repo is None:
                entry['errors'].append('Would be created on a real run.')
                continue
            if created:
                created_repos.add(team['repo'])
            if team['status'] == 'archived':
                if not repo.get('archived'):
                    change('PATCH', '/repos/' + org + '/' + team['repo'], {'archived': True}, 'archive ' + team['repo'] + ' (read only)')
                continue
            if repo.get('archived'):
                change('PATCH', '/repos/' + org + '/' + team['repo'], {'archived': False}, 'unarchive ' + team['repo'])
            if private:
                ensure_private(org, repo)
            if repo.get('homepage') != entry['site']:
                change('PATCH', '/repos/' + org + '/' + team['repo'], {'homepage': entry['site']}, 'update the website link for ' + team['repo'])
            team_ids[team['repo']] = ensure_team(org, team['repo'], team['name'] + ', ' + team['campus'] + ', ' + team['semester'], 'secret')
            ensure_team_access(org, team['repo'], team['repo'])
            if reviewer_id:
                ensure_team_access(org, reviewer_slug, team['repo'])
        except ApiError as error:
            entry['errors'].append(str(error))
            log('  problem: ' + str(error))

    roster = read_repo_json(org, records_repo, 'roster.json', {'students': []})
    invites = read_repo_json(org, records_repo, 'invites.json', {'students': {}})
    roster['students'] = [s for s in roster.get('students', []) if s.get('id')]
    members = {}
    try:
        members = sync_students(settings, teams, team_ids, roster, invites, problems)
    except ApiError as error:
        problems.append('Students: ' + str(error))

    for team, entry in zip(teams, status_teams):
        if team['status'] != 'active' or entry['errors']:
            continue
        try:
            sections = section_states(config, team)
            tasks = task_states(config, team, sections, now, zone, problems)
            if not private:
                ensure_pages(org, team['repo'])
            ensure_rulesets(org, team['repo'], reviewer_id, locked_patterns(sections, tasks))
            if private:
                strip_site_code(org, settings['template_repo'], team['repo'], template_tree)
            elif template_tree:
                update_site_files(org, settings['template_repo'], team['repo'], template_tree)
            if settings.get('limit_comments_to_team', True) and not private:
                ensure_interaction_limit(org, team['repo'])
            entry['members'] = [m['username'] for m in members.get(team['repo'], [])]
            entry['snapshots'] = take_snapshots(org, team['repo'], tasks, now)
            put_file(org, team['repo'], 'course.json', course_json(settings, team, members.get(team['repo'], []), sections, tasks),
                     'Update course settings (sync)', 'update course.json')
            put_file(org, team['repo'], 'CODEOWNERS', codeowners_text(sections, tasks, instructor),
                     'Update locked pages (sync)', 'update CODEOWNERS')
            if team['repo'] in created_repos and not DRY_RUN and not private:
                try:
                    request('POST', '/repos/' + org + '/' + team['repo'] + '/actions/workflows/deploy.yml/dispatches', {'ref': 'main'})
                except ApiError as error:
                    log('  could not start the first website build: ' + str(error))
            entry['late'] = late_changes(org, team['repo'], tasks, now)
            issues, comments = read_threads(org, team['repo'])
            entry['threads'] = len(issues)
            entry['open_threads'] = sum(1 for i in issues if i['state'] == 'open' and not i['title'].startswith('['))
            entry['waiting'] = [{'number': p['number'], 'title': p['title'], 'url': p['html_url'], 'author': p['user']['login']}
                                for p in get_all('/repos/' + org + '/' + team['repo'] + '/pulls?state=open')]
            _, recent = request('GET', '/repos/' + org + '/' + team['repo'] + '/commits?sha=main&per_page=30')
            latest = [c for c in (recent or []) if not c['commit']['message'].split('\n')[0].endswith('(sync)')]
            if latest:
                entry['last_change'] = {'date': latest[0]['commit']['author']['date'],
                                        'who': (latest[0].get('author') or {}).get('login') or latest[0]['commit']['author']['name']}
            archive_threads(settings, team['repo'], issues, comments)
        except ApiError as error:
            entry['errors'].append(str(error))
            log('  problem: ' + str(error))

    # Private: invitation status by student. Public: team status without personal data.
    invites['updated'] = now_utc_text()
    previous_invites = read_repo_json(org, records_repo, 'invites.json', {})
    if {k: v for k, v in previous_invites.items() if k != 'updated'} != {k: v for k, v in invites.items() if k != 'updated'}:
        try:
            put_file(org, records_repo, 'invites.json', json.dumps(invites, indent=1, sort_keys=True) + '\n',
                     'Update invitation status (sync)', 'update invitation status')
        except ApiError as error:
            problems.append('Invitation status: ' + str(error))

    status = {'teams': status_teams, 'problems': problems, 'log': LOG[-60:]}
    # Team status names members and late work, so it lives in the private records repository.
    previous = read_repo_json(org, records_repo, 'status.json', {})
    if {k: v for k, v in previous.items() if k not in ('updated', 'log')} != {k: v for k, v in status.items() if k != 'log'}:
        status['updated'] = now_utc_text()
        try:
            put_file(org, records_repo, 'status.json', json.dumps(status, indent=1) + '\n',
                     'Update status (sync)', 'update the dashboard status')
        except ApiError as error:
            problems.append('Status: ' + str(error))
    try:
        admin_repo = settings.get('admin_repo', 'course-admin')
        old, current = request('GET', '/repos/' + org + '/' + admin_repo + '/contents/status.json?ref=main', allow=(404,))
        if old == 200:
            change('DELETE', '/repos/' + org + '/' + admin_repo + '/contents/status.json',
                   {'message': 'Move team status to the private records repository (sync)', 'sha': current['sha'], 'branch': 'main'},
                   'remove the old public status.json')
    except ApiError as error:
        problems.append('Old status file: ' + str(error))

    for problem in problems:
        log('Problem: ' + problem)
    log('Sync finished.')
    return 1 if any(t['errors'] for t in status_teams if t.get('status') != 'archived' and not DRY_RUN) else 0


if __name__ == '__main__':
    sys.exit(main())
