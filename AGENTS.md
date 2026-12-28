# AGENTS.md - Rules for this repository

Read and follow these rules for every change in this repository.

## Identity and credentials

- Only the GitHub account `mr-nicky-dev` is allowed.
- Use this git identity for every commit:
  - Name: `mr-nicky-dev`
  - Email: `210649914+mr-nicky-dev@users.noreply.github.com`
- Git push and all GitHub authentication operations must exclusively use credentials belonging to `mr-nicky-dev`.
- Strictly prohibit using, adding, storing, or authenticating with credentials from any other account, user, bot, or tool.
- If credentials belonging to another account are found in staged changes, commits, or files being prepared for commit, remove them before committing or pushing.
- Never include credentials belonging to another account in any commit.
- Do not commit tokens, passwords, private keys, cookies, or personal credentials.
- Do not add trailers or co-authors that are not `mr-nicky-dev`.
- Never write `Co-Authored-By`, `Generated with`, `Codebuff`, `codebuff-team`, or any other AI/tool identity in commits, messages, files, or documentation.
- Commit messages must not contain attribution to any tool or account other than `mr-nicky-dev`.
- Before every commit and push, verify that Git identity and authentication belong exclusively to `mr-nicky-dev`.
- Never silently switch to another GitHub account to resolve authentication problems.

## Start of work

- At the start of every session or task in this repository, check that the `gh` CLI is installed (`gh --version`).
- If `gh` is not installed, install it automatically without asking.
- Kali does not ship `gh` in its repos, so add the official GitHub CLI repo:

  ```bash
  sudo mkdir -p -m 755 /etc/apt/keyrings
  curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg \
    | sudo tee /etc/apt/keyrings/githubcli-archive-keyring.gpg > /dev/null
  sudo chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
    | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null
  sudo apt-get update && sudo apt-get install -y gh
  ```

- On other distros use their package manager.
- Check the login state with `gh auth status`.
- If not logged in, run `gh auth login` and log in as `mr-nicky-dev` only.
- Confirm the active account is `mr-nicky-dev`.
- If login as another account is active, stop and report it to the user before any git work.
- Never store or add credentials for another account.

## Push workflow

- After each update, commit and push to `origin main` as `mr-nicky-dev`.
- Use the existing `gh` login (`gh auth git-credential`).
- Do not create other credential files.
- Before committing, inspect the staged diff for:
  - Secrets and sensitive information.
  - Credentials belonging to accounts other than `mr-nicky-dev`.
  - Identity text or attribution other than `mr-nicky-dev`.
- Remove prohibited credentials and identity information from staged changes before committing.
- Before pushing, verify the active GitHub account and Git identity again.
- Never push using credentials belonging to another account.

## Scope

- Document what was tested and what was not tested.
