import { execFileSync, execSync } from 'node:child_process';
import http from 'node:http';
import path from 'node:path';
import { test as base, chromium } from '@playwright/test';

async function findPopupTarget(cdp, extensionId) {
    const popupUrl = `chrome-extension://${extensionId}/gopassbridge.html`;
    for (let i = 0; i < 60; i++) {
        const { targetInfos } = await cdp.send('Target.getTargets');
        const target = targetInfos.find((info) => info.url === popupUrl);
        if (target) {
            return target;
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`Timed out waiting for action popup target: ${popupUrl}`);
}

async function evaluateInTarget(cdp, targetId, expression) {
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId, flatten: false });
    const messageId = 1;

    try {
        const responsePromise = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => {
                cdp.off('Target.receivedMessageFromTarget', onMessage);
                reject(new Error('Timed out waiting for action popup evaluation'));
            }, 5000);

            function onMessage(event) {
                if (event.sessionId !== sessionId) return;
                const payload = JSON.parse(event.message);
                if (payload.id !== messageId) return;
                clearTimeout(timeout);
                cdp.off('Target.receivedMessageFromTarget', onMessage);
                if (payload.error) {
                    reject(new Error(payload.error.message));
                } else if (payload.result?.exceptionDetails) {
                    reject(
                        new Error(
                            payload.result.exceptionDetails.exception?.description ||
                                payload.result.exceptionDetails.text
                        )
                    );
                } else {
                    resolve(payload.result?.result?.value);
                }
            }

            cdp.on('Target.receivedMessageFromTarget', onMessage);
        });

        await cdp.send('Target.sendMessageToTarget', {
            sessionId,
            message: JSON.stringify({
                id: messageId,
                method: 'Runtime.evaluate',
                params: {
                    expression,
                    awaitPromise: true,
                    returnByValue: true,
                },
            }),
        });

        return await responsePromise;
    } finally {
        await cdp.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
}

export const test = base.extend({
    page: async ({ context }, use) => {
        const page = await context.newPage();
        page.on('console', (msg) => console.log('[CONSOLE LOG]', msg.text()));
        await use(page);
    },

    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires object destructuring for dependency injection
    context: async ({}, use) => {
        // We assume 'make develop' has been run, which creates the 'chrome' directory in the root.
        const pathToExtension = path.join(import.meta.dirname, '../../../chrome');

        // Launch Chrome with the extension loaded
        const context = await chromium.launchPersistentContext('', {
            channel: 'chromium', // Required for headless extension support
            args: [
                `--disable-extensions-except=${pathToExtension}`,
                `--load-extension=${pathToExtension}`,
                '--host-resolver-rules=MAP *.test 127.0.0.1',
            ],
        });

        await use(context);

        try {
            // Workaround to stop gpg-agent in the container
            execSync('gpgconf --kill gpg-agent');
        } catch (error) {
            console.log('failed to kill gpg-agent', error);
        }

        await context.close();
    },

    serviceWorker: async ({ context }, use) => {
        // Wait for the service worker to load (Manifest V3)
        let [serviceWorker] = context.serviceWorkers();
        if (!serviceWorker) {
            serviceWorker = await context.waitForEvent('serviceworker');
        }
        await use(serviceWorker);
    },

    extensionId: async ({ serviceWorker }, use) => {
        const extensionId = serviceWorker.url().split('/')[2];
        await use(extensionId);
    },

    // biome-ignore lint/correctness/noEmptyPattern: Playwright requires object destructuring for dependency injection
    gopass: async ({}, use) => {
        const createdSecrets = new Set();

        const api = {
            insert(name, content) {
                execFileSync('gopass', ['insert', '-f', '-m', name], {
                    input: content,
                    encoding: 'utf-8',
                });
                createdSecrets.add(name);
            },
            track(name) {
                createdSecrets.add(name);
            },
            show(name) {
                return execFileSync('gopass', ['show', name], { encoding: 'utf-8' });
            },
            showPassword(name) {
                return execFileSync('gopass', ['show', '-o', name], { encoding: 'utf-8' });
            },
        };

        await use(api);

        for (const name of createdSecrets) {
            try {
                console.log(`[GOPASS] Cleaning up entry: ${name}`);
                execFileSync('gopass', ['rm', '-f', name], { stdio: 'ignore' });
            } catch {
                // Ignore cleanup errors if secret was never created or already deleted
            }
        }
    },

    actionPopup: async ({ context, page, serviceWorker, extensionId }, use) => {
        async function runInPopup(expression) {
            const cdp = await context.newCDPSession(page);
            try {
                const target = await findPopupTarget(cdp, extensionId);
                return await evaluateInTarget(cdp, target.targetId, expression);
            } finally {
                await cdp.detach().catch(() => {});
            }
        }

        function queryInPopup(selector, shouldClick) {
            return runInPopup(`new Promise((resolve, reject) => {
                const deadline = Date.now() + 4000;
                const poll = () => {
                    const el = document.querySelector(${JSON.stringify(selector)});
                    if (el) {
                        ${shouldClick ? 'el.click();' : ''}
                        return resolve(el.textContent);
                    }
                    if (Date.now() > deadline) {
                        return reject(new Error('Selector not found in popup: ' + ${JSON.stringify(selector)}));
                    }
                    setTimeout(poll, 50);
                };
                poll();
            })`);
        }

        await use({
            async open() {
                await serviceWorker.evaluate(() => chrome.action.openPopup());
            },
            waitForSelector(selector) {
                return queryInPopup(selector, false);
            },
            click(selector) {
                return queryInPopup(selector, true);
            },
            async waitForClose() {
                const popupUrl = `chrome-extension://${extensionId}/gopassbridge.html`;
                const cdp = await context.newCDPSession(page);
                try {
                    await expect
                        .poll(async () => {
                            const { targetInfos } = await cdp.send('Target.getTargets');
                            return targetInfos.some((info) => info.url === popupUrl);
                        })
                        .toBe(false);
                } finally {
                    await cdp.detach().catch(() => {});
                }
            },
        });
    },

    testServer: [
        // biome-ignore lint/correctness/noEmptyPattern: Playwright requires object destructuring for dependency injection
        async ({}, use) => {
            let expectedBasicAuth = null;

            const server = http.createServer((req, res) => {
                if (req.url === '/login' && req.method === 'GET') {
                    res.writeHead(200, { 'Content-Type': 'text/html' });
                    res.end(`<!doctype html>
<html>
  <body>
    <form method="POST" action="/submit">
      <input id="username" name="username" type="text">
      <input id="password" name="password" type="password">
      <button type="submit">Log in</button>
    </form>
  </body>
</html>`);
                } else if (req.url === '/submit' && req.method === 'POST') {
                    let body = '';
                    req.on('data', (chunk) => {
                        body += chunk;
                    });
                    req.on('end', () => {
                        res.writeHead(200, { 'Content-Type': 'text/html' });
                        res.end(`<!doctype html><html><body><div id="result">${body}</div></body></html>`);
                    });
                } else if (req.url === '/basic-auth') {
                    const authHeader = req.headers.authorization;
                    if (expectedBasicAuth && authHeader) {
                        const expectedHeader = `Basic ${Buffer.from(
                            `${expectedBasicAuth.username}:${expectedBasicAuth.password}`
                        ).toString('base64')}`;
                        if (authHeader === expectedHeader) {
                            res.writeHead(200, { 'Content-Type': 'text/html' });
                            res.end(
                                `<!doctype html><html><body><div id="auth-ok">Authenticated as ${expectedBasicAuth.username}</div></body></html>`
                            );
                            return;
                        }
                    }
                    res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="Test"' });
                    res.end('Unauthorized');
                } else {
                    res.writeHead(200, { 'Content-Type': 'text/html' });
                    res.end('<!doctype html><html><body><h1>Example Site</h1></body></html>');
                }
            });

            await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
            const { port } = server.address();

            await use({
                url(pathname = '/') {
                    return `http://example.test:${port}${pathname}`;
                },
                setBasicAuth(username, password) {
                    expectedBasicAuth = { username, password };
                },
            });

            await new Promise((resolve) => server.close(resolve));
        },
        { scope: 'worker' },
    ],
});

export const expect = test.expect;
