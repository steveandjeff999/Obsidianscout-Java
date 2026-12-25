# Workflow tests

These tests start the real server jar, sign in through the login page, and use the site in Chrome the way people do.
Pages, JavaScript, API, database and background jobs are tested together, for every account type: superadmin, admin,
analytics, custom, scout, a member of another team, and a visitor without an account.

## Running them

You need JDK 25, Node 22 or newer, and Google Chrome.

```
gradlew runlivetest
```

This builds the jar, installs the browser driver if it is missing, and runs every workflow under one configuration:
FRC in a desktop browser. Allow about 20 minutes. `gradlew workflowTest` does the same for every configuration, one after
another. Neither is part of `gradlew test`, `check` or `build`.

To choose what runs, use the runner itself, with any of the options below:

```
npm ci --prefix src/test/workflow
gradlew shadowJar
node src/test/workflow/run.mjs
```

Each run copies the jar first, so you can keep building meanwhile. Heavy load on the computer makes steps time out.

| Option | What it does |
| --- | --- |
| `--config a,b` | Runs only these configurations |
| `--only 04,05` | Runs onboarding (the others need its accounts) and the workflow files starting with these numbers |
| `--list` | Lists the configurations |
| `--jar file`, `--out folder` | Uses another server jar or report folder |

| Variable | What it does |
| --- | --- |
| `WORKFLOW_HEADED=1`, `WORKFLOW_SLOWMO=250` | Shows the browser, slowed down |
| `WORKFLOW_BROWSER_CHANNEL`, `WORKFLOW_BROWSER_PATH` | Uses another browser, such as `msedge` |
| `WORKFLOW_JAVA` | The `java` to run the server with |
| `WORKFLOW_TRACE=0` | Doesn't record traces |
| `WORKFLOW_POSTGRES_URL` | Adds a PostgreSQL configuration. Use an empty scratch database: the tests write to it |

## Configurations

Each one gets its own server, database and browsers. They are defined in `matrix.mjs`.

| Name | Covers |
| --- | --- |
| `frc-http-desktop` | FRC, HTTP, security observing, photos in the database, desktop, dark |
| `ftc-https-enforced` | FTC, HTTPS with secure cookies, security enforcing, photos in the local blob store, desktop, light |
| `frc-smooth-navigation` | Like `frc-http-desktop`, dark, with the `soft_navigation` flag on for every workflow |
| `frc-phone-spanish` | FRC, HTTP, phone with touch, Spanish, service worker on |

## Is it safe to run?

Yes. The server runs in `build/workflow-tests/<configuration>/server` with its own settings, database, secrets and free
ports, and only listens on this computer. It never touches the project's `config/` or `data/`. Its web requests to other
sites are cut off, the browser may only open the test server, and email goes to a fake mailbox inside the test.

## When something fails

A step fails if its own checks fail, or if the app had a JavaScript error, failed request or dialog nobody planned for.
Look in `build/workflow-tests/<configuration>/`:

- `evidence/*.png`: what every browser showed at that moment
- `evidence/trace-*.zip`: a recording of the run; open it at trace.playwright.dev, which reads it on your own computer
- `server/server-output.log`: the server's log
- `junit.xml`: results for CI

## Adding to them

Steps live in `workflows/`, run in order, and share one `world`. Go through the page with `actor.click`, `fill` and
`during` (which waits for the API call that a click causes). Use ids, not visible text: one configuration runs in Spanish.
Wrap a failure that should happen in `actor.expecting` or `actor.refused`. A new page needs a rule in `lib/access.mjs`.

For an app bug that isn't fixed yet, write the step for the correct behavior and give it a `knownIssue`. It is reported
as "todo" and doesn't fail the run. Remove the note when the bug is fixed.
