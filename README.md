# Course admin

This repository runs every team site for Introduction to Advertising. You work in the dashboard. It saves your choices, and the sync applies them to GitHub in about a minute.

Dashboard: https://junha-kim-advertising.github.io/course-admin/

Course site for students: https://junha-kim-advertising.github.io. Post this one address in Canvas. Students sign in there and land on their own team's site. You see every team there.

The organization and every setting below are school neutral. To move to another school, change the email domain, campuses, time zone, and color under **Course settings**.

## One time setup

### 1. Token for the dashboard and the sync

The dashboard and the sync both use one token. Only you can create it.

1. Open https://github.com/settings/tokens/new (Settings, Developer settings, Personal access tokens, Tokens (classic), Generate new token).
2. Note: `course admin`. Expiration: the end of the academic year.
3. Scopes: check **repo**, **workflow**, and **admin:org**.
4. Click **Generate token** and copy it. Save it in your password manager.
5. In this repository, open **Settings**, then **Secrets and variables**, then **Actions**, then **New repository secret**. Name it `ADMIN_TOKEN` and paste the token.
6. Open the dashboard and paste the same token to sign in.

When the token expires, make a new one, replace the secret, and sign in to the dashboard with it.

### 2. Sign-in for students on the team sites (about 15 minutes)

Students edit pages, comment, and see history on their team site. For that, the site needs a small free helper on Cloudflare and a GitHub App. Do these in order.

**A. Create the helper on Cloudflare**

1. Sign up for a free account at https://dash.cloudflare.com/sign-up.
2. Open **Workers and Pages**, click **Create**, then **Create Worker**. Name it `team-sites-sign-in` and click **Deploy**.
3. Click **Edit code**. Delete everything in the editor, paste the whole content of `sign-in-helper.js` from this repository, and click **Deploy**.
4. Copy the helper address shown at the top, for example `https://team-sites-sign-in.yourname.workers.dev`.

**B. Create the GitHub App**

1. Open https://github.com/organizations/junha-kim-advertising/settings/apps/new.
2. GitHub App name: `Advertising team sites`. Homepage URL: `https://junha-kim-advertising.github.io`.
3. Callback URL: the helper address followed by `/callback`, for example `https://team-sites-sign-in.yourname.workers.dev/callback`.
4. Leave **Expire user authorization tokens** checked. Leave **Request user authorization (OAuth) during installation** unchecked.
5. Under Webhook, uncheck **Active**.
6. Under Repository permissions, set **Contents**, **Issues**, and **Pull requests** to **Read and write**. Leave everything else as is.
7. Where can this GitHub App be installed: **Only on this account**. Click **Create GitHub App**.
8. On the next page, copy the **Client ID**. Click **Generate a new client secret** and copy the secret.
9. In the left menu, click **Install App**, then **Install** next to junha-kim-advertising, choose **All repositories**, and click **Install**.

**C. Connect the two**

1. Back in Cloudflare, open the `team-sites-sign-in` worker, then **Settings**, then **Variables and Secrets**.
2. Add `GITHUB_CLIENT_ID` as Text with the Client ID.
3. Add `GITHUB_CLIENT_SECRET` as Secret with the client secret.
4. Add `ALLOWED_ORIGIN` as Text with `https://junha-kim-advertising.github.io`. Click **Deploy**.
5. In the dashboard, open **Overview**, paste the helper address under **Sign-in on team sites**, and click **Save address**.

About a minute later the course site and every team site show **Sign in**. A student signs in once with GitHub, approves the app, and lands on their team's site.

### 3. Private team sites (optional, needs GitHub Team)

GitHub's free plan cannot keep locks on private repositories, so team sites stay public until the organization has the GitHub Team plan, which is free for teachers.

1. Apply as a teacher at https://github.com/settings/education/benefits with your school email and proof that you teach there.
2. After approval, upgrade the `junha-kim-advertising` organization to GitHub Team from the GitHub Education benefits page.
3. In the dashboard, open **Course settings**, check **Private team sites**, and click **Save settings**.

The next sync makes every team repository private, takes down the old per-team websites, and removes site code from the team repositories. Students keep using the course site. Each one can open only their own team.

## Everyday work in the dashboard

| You want to | Do this |
|---|---|
| Start a semester | Click **New semester or campus**. You can copy tasks and section locks from the one shown now. |
| Add students | **Students and teams**, then **Add students**. In Canvas, open Grades, then Export, and drop that file in. Emails come from each NetID. |
| Create a team | **New team**. Enter the brand. The site address fills itself in. |
| Assign students | Drag each student card onto a team, then click **Save and apply**. Each student gets a GitHub email invitation that opens their own team site and nothing else. |
| Move or remove a student | Drag the card to another team, or click the card and choose **Remove from course**. |
| Add, change, or delete a task | **Tasks**. A task applies to every team in the semester and campus shown, and to no other. |
| Open or close a task now | **Tasks**, then **Open now** or **Closed**. **Follow dates** returns it to its open and due times. |
| Lock or unlock a section | **Sections**. Make an exception for one team at the bottom of that page. |
| Approve an edit to a locked page | **Overview** lists every change waiting for you. Click **Review**, read what changed, then **Approve and save** or **Reject**. |
| Comment on a team's work | Open the team from the course site. Click **Comment** under any heading, or select text and click **Comment on selected text**. Edit, resolve, and delete comments there. |
| End a semester | Click **Edit team** on each team and check **Archived**. The site stays online and becomes read only. |

Nothing changes for students until you click **Save and apply**.

## What students do

1. Accept the email invitation. A student without a GitHub account creates one from that email.
2. Open the course site, https://junha-kim-advertising.github.io, and click **Sign in with GitHub**. Their team's site opens.
3. Click **Edit this page** on any open page. Each part of the page is a text box, a list, or a table row. Click **Save changes**.
4. Comment, reply, and see the history of every page on the site itself.

When a student accepts, the sync matches their GitHub username to the roster. If two students on one team accept in the same 15 minutes, the dashboard asks you to pick which username belongs to whom.

## Privacy

- The roster, with names and emails, is kept in `course-records`, a private repository. Students cannot see it.
- With **Private team sites** on, each team site opens only for its members and you. Without it, anyone who has a team site's address can read it.
- Team sites show each student's GitHub username or the name the student chose, never the roster name.
- `status.json`, the dashboard's team status, is kept in `course-records` with the roster.

## What runs where

- `sync.py` runs from `.github/workflows/sync.yml` when the dashboard saves, every 15 minutes, and when you click **Run the sync now** in the dashboard. GitHub can delay scheduled runs by several minutes, so a task may lock a few minutes after its due time. The frozen copy for grading is always the last change saved before the due time.
- The sync keeps the organization locked down. Members have no access to any repository except their own team's, and cannot create repositories.
- Locks are enforced by a rule on each team site. A change to a locked file needs approval from the `instructors` team (you).
- GitHub allows 50 email invitations per day for an organization younger than one month and 500 after that. If the limit is reached, the sync sends the rest on its next runs.
- GitHub invitations expire after 7 days. The dashboard shows **Invitation failed** for those. Click the student and choose **Send the invitation again**.
- GitHub pauses scheduled workflows in a public repository after 60 days without activity. If that happens during a break, open the Actions tab and turn the workflow back on.

## Files

| File | What it holds |
|---|---|
| `index.html`, `admin.js`, `admin.css` | The dashboard |
| `settings.json` | Organization, instructor, time zone, campuses, email domain |
| `config.json` | Teams, section locks for each semester and campus, tasks. Written by the dashboard. |
| `course-records/status.json` | Private. Team status for the dashboard, including late work. Written by the sync. |
| `sync.py` | Applies everything to GitHub |
| `sign-in-helper.js` | The code you paste into the Cloudflare worker |
| `course-records/roster.json` | Private. Students, emails, team assignments. Written by the dashboard. |
| `course-records/invites.json` | Private. Invitation status for each student. Written by the sync. |
