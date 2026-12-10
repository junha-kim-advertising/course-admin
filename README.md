# Course admin

This repository controls every team site for Introduction to Advertising. You change a settings file here, and the sync applies it to all team sites within a few minutes.

Dashboard: https://rbs-advertising.github.io/course-admin/

## One time setup

The sync needs a token so it can create team repositories, invite students, and lock pages for you. Only you can create it.

1. Open https://github.com/settings/tokens/new (Settings, Developer settings, Personal access tokens, Tokens (classic), Generate new token).
2. Note: `course admin sync`. Expiration: the end of the academic year, or longer.
3. Scopes: check **repo**, **workflow**, and **admin:org**. The last one lets the sync give the instructors team access to each new team site.
4. Click **Generate token** and copy it.
5. In this repository, open **Settings**, then **Secrets and variables**, then **Actions**, then **New repository secret**.
6. Name: `ADMIN_TOKEN`. Paste the token as the secret. Click **Add secret**.
7. Open the **Actions** tab, choose **Sync course**, click **Run workflow**. Check **Only report what would change** the first time if you want a preview.

When the token expires, make a new one and replace the secret. Nothing else changes.

## Everyday tasks

| You want to | Do this |
|---|---|
| Create a team | Add a row to `teams.csv`. Use a name like `2027sp-nb-peloton` (semester, campus, brand). The sync creates the site. |
| Assign students | Add rows to `members.csv` with the team, the student's GitHub username, and the name they chose. Students receive an invitation email and must accept it. |
| Remove a student | Change their status in `members.csv` to `removed`. |
| Add, change, or delete a task | Edit `tasks.csv`. Each task has an open time and a due time. |
| Open or close a task now | Set its `status` to `open` or `closed`. Set it back to `auto` to follow the times. |
| Lock or unlock a section | Edit `sections.csv`. `open` means students can edit, `readonly` means visible but locked, `closed` means listed with a lock and hidden. |
| Make an exception | Add a row to `section-overrides.csv` for one semester, one campus, or one team. |
| Comment on a team's work | Open the team site. Click **Comment** under any heading, or select text and click **Comment on selected text**. The team is mentioned, so they get an email. |
| Edit, resolve, or delete a comment | Open the thread from the site (**Reply, edit, or resolve on GitHub**). Use the menu on any comment to edit or delete. Click **Close issue** to resolve. |
| See changes waiting for you | When a student edits a locked page, the change waits as a pull request that needs approval from the `instructors` team (you). The dashboard shows the count. Open it, click **Review changes**, choose **Approve**, then merge. Or close it to reject the change. |
| End a semester | Set each team's `status` in `teams.csv` to `archived`. The site stays online and becomes read only. |

Times are Eastern and written as `YYYY-MM-DD HH:MM`. A date without a time means 11:59 pm for due times.

## What runs where

- `sync.py` with `.github/workflows/sync.yml` runs when you save a settings file, every 15 minutes, and when you click Run workflow. GitHub can delay scheduled runs by several minutes, so a task may lock a few minutes after its due time. The frozen copy for grading is always the last change saved before the due time, so the delay does not affect grading.
- Each team repository publishes its own site and merges student edits to open pages automatically.
- Locks are enforced by a GitHub rule on each team site. Any change to a locked file needs approval from the `instructors` team, and students cannot change that rule. `CODEOWNERS` in each team site lists the same locked files so students can see them.
- `course-records` is a private repository where the sync keeps a copy of every comment thread, so a deleted comment is still on record.
- GitHub pauses scheduled workflows in a public repository after 60 days without activity. The sync records activity whenever something changes, so this only matters during long breaks. If it happens, open the Actions tab and turn the workflow back on.

## Files

| File | What it holds |
|---|---|
| `settings.json` | Organization, template repository, instructor username and display name, time zone |
| `teams.csv` | repo, semester, campus, brand, team_name, status |
| `members.csv` | repo, username, display_name, status |
| `sections.csv` | section, title, status for the nine sections |
| `section-overrides.csv` | applies_to (a semester, a campus, or a team repo), section, status |
| `tasks.csv` | task_id, title, section, file, applies_to, opens, due, lock_after_due, status, instructions |
| `dashboard.json` | Written by the sync for the dashboard. Do not edit. |
