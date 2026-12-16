# Put TestPilot online in ten minutes (free, on Render)

Cursor, Claude Code and Antigravity run TestPilot on your own computer, so they need nothing here. **ChatGPT and claude.ai** can only use tools that live on the internet. This guide puts your own TestPilot online on [Render](https://render.com), a hosting service with a free plan, and protects it with a passcode only you know.

You need: a GitHub account (you already have one) and about ten minutes. No credit card is needed for the free plan, but Render may ask for one to verify you; the free plan is not charged.

## Step 1. Choose a passcode

Think of a passcode of **at least 12 characters**, for example three random words with a number: `river-lamp-42-orange`. You type it once each time you connect ChatGPT or claude.ai. Keep it somewhere safe, like your password manager. Never paste it into a chat.

## Step 2. Press the Deploy button

1. Open the TestPilot page on GitHub and press **Deploy to Render** (or open this link: <https://render.com/deploy?repo=https://github.com/seawandererind-hash/testpilot-mcp>).
2. Render asks you to sign in. Choose **GitHub** and allow it.
3. You see a page called **Blueprint** (Render's word for "a ready-made setup"). It lists one service called **testpilot**.
4. In the box **TESTPILOT_PASSCODE**, type your passcode from step 1.
5. Press **Deploy Blueprint** (on some screens it says **Apply**).

Render now builds TestPilot. This takes 3 to 6 minutes the first time. When the dot next to **testpilot** turns green and says **Live**, it is ready.

## Step 3. Find your TestPilot address

1. In Render, open the **testpilot** service.
2. At the top you see an address like `https://testpilot-ab12.onrender.com`. Click it.
3. The page should say **TestPilot MCP ... is running** and show the **Connector URL**, which is that address with `/mcp` at the end, for example `https://testpilot-ab12.onrender.com/mcp`. Copy it.

## Step 4. Connect claude.ai

1. In claude.ai, open **Settings → Connectors** (some screens say **Customize → Connectors**) and choose **Add custom connector**.
2. Name: `TestPilot`. URL: the Connector URL from step 3. Leave the advanced settings empty.
3. Press **Add**, then **Connect**. A TestPilot page opens asking for your passcode. Type it and press **Sign in**. You are sent back to claude.ai.
4. In a new chat, turn on TestPilot from the tools menu and say: **"Set up test automation"**.

## Step 5. Connect ChatGPT

1. In ChatGPT, open **Settings → Apps → Advanced settings** and turn on **Developer mode** (your plan or workspace admin must allow it).
2. Go back to **Apps** and choose **Create**. Name: `TestPilot`. URL: the Connector URL from step 3. Authentication: **OAuth**. Tick that you trust this app and press **Create**.
3. A TestPilot page opens asking for your passcode. Type it and press **Sign in**.
4. In a new chat, pick TestPilot from the **+** menu and say: **"Set up test automation"**.

## Good to know about the free plan

- **It sleeps.** After 15 minutes without use, Render puts the free service to sleep, and waking it takes about a minute. ChatGPT and claude.ai only wait a few seconds, so **open your TestPilot address in the browser first** (step 3), wait until the page shows, then use it in chat.
- **It forgets files when it sleeps or restarts.** Your sign-in keeps working, but the workspace files TestPilot made on the server are gone. At the end of a session, ask TestPilot for a **zip download** or a **pull request**, so your work ends up with you.
- **It never runs your tests.** The online TestPilot plans and writes the test project. Running tests in a browser happens on your computer (Cursor, Claude Code, the TestPilot app) or in CI.
- **Always awake and keeps files**: in Render, change the service's plan to **Starter** (paid, about 7 US dollars a month) and add a 1 GB disk at `/data` (see the commented lines in `render.yaml`).

## Changing things later

- **New passcode**: Render → testpilot → **Environment** → edit `TESTPILOT_PASSCODE` → **Save changes**. Render restarts TestPilot and everyone is signed out; connect again with the new passcode.
- **Updates**: Render rebuilds TestPilot by itself whenever the `main` branch on GitHub changes. To update by hand: **Manual Deploy → Deploy latest commit**.
- **Pull requests from the online TestPilot** (optional): add `TESTPILOT_GITHUB_TOKEN` (a GitHub fine-grained token with Contents and Pull requests read and write) and `TESTPILOT_GITHUB_OWNERS` (your GitHub name) under **Environment**. See [hosting.md](hosting.md#2-pull-requests-optional).
- **Turn it off**: Render → testpilot → **Settings** → **Suspend** or **Delete Web Service**.

## If something goes wrong

| What you see | What to do |
|---|---|
| The deploy fails with **TESTPILOT_PASSCODE must be at least 12 characters** | Render → testpilot → Environment: make the passcode longer, save |
| claude.ai or ChatGPT says it **could not connect** | Open your TestPilot address in the browser, wait until it shows the "is running" page, then try again (it was asleep) |
| The sign-in page says **Unknown app** | You changed the passcode. Remove the connector in claude.ai or ChatGPT and add it again |
| **Too many wrong passcodes** | Wait 15 minutes, then type the passcode carefully |
| Anything else | Render → testpilot → **Logs** shows what TestPilot printed; lines start with `[testpilot]` |

For a company-wide server with company sign-in (Microsoft Entra ID, Okta, Auth0, Google), use [hosting.md](hosting.md) instead.
