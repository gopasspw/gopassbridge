'use strict';

function initPasskeyPicker() {
    document.title = browser.i18n.getMessage('passkeyPickerTitle');

    const requestId = new URLSearchParams(window.location.search).get('requestId');
    if (!requestId) {
        window.close();
        return Promise.resolve();
    }

    let submitted = false;

    // An idle port alone doesn't keep a Chrome MV3 worker alive. Only send
    // messages while the bounded picker session is active.
    const keepAlive = setInterval(async () => {
        const reply = await browser.runtime.sendMessage({ type: 'PASSKEY_PICKER_PING', requestId }).catch(() => null);
        if (!reply?.ok) {
            closePicker();
        }
    }, 20000);

    function closePicker() {
        clearInterval(keepAlive);
        window.close();
    }

    function submitResult(payload) {
        if (submitted) {
            return Promise.resolve();
        }
        submitted = true;
        return browser.runtime
            .sendMessage(Object.assign({ type: 'PASSKEY_PICKER_RESULT', requestId }, payload))
            .catch(() => {})
            .then(closePicker);
    }

    const fallbackButton = document.getElementById('passkey_fallback');
    const cancelButton = document.getElementById('passkey_cancel');

    fallbackButton.addEventListener('click', () => {
        submitResult({ action: 'fallback' });
    });

    cancelButton.addEventListener('click', () => {
        submitResult({ action: 'cancel' });
    });

    document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
            submitResult({ action: 'cancel' });
        }
    });

    return browser.runtime
        .sendMessage({ type: 'PASSKEY_PICKER_GET', requestId })
        .then((data) => {
            if (!data || !Array.isArray(data.candidates)) {
                closePicker();
                return;
            }

            document.getElementById('passkey_header').hidden = false;
            document.getElementById('passkey_origin').textContent = data.origin || '';

            const list = document.getElementById('passkey_list');
            if (data.candidates.length === 0) {
                list.textContent = browser.i18n.getMessage('passkeyPickerNoMatches');
                fallbackButton.focus();
                return;
            }
            list.textContent = '';

            data.candidates.forEach((cand) => {
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'login passkey-item';

                const primary = document.createElement('span');
                primary.className = 'passkey-user';
                primary.textContent = cand.user_display_name || cand.user_name || cand.entry;
                button.appendChild(primary);

                const meta = document.createElement('span');
                meta.className = 'passkey-meta';
                meta.textContent =
                    cand.user_name && cand.user_display_name && cand.user_name !== cand.user_display_name
                        ? `${cand.user_name} — ${cand.entry}`
                        : cand.entry;
                button.appendChild(meta);

                button.addEventListener('click', () => {
                    submitResult({ action: 'select', credentialId: cand.id });
                });

                list.appendChild(button);
            });

            list.firstChild.focus();
        })
        .catch(closePicker);
}

window.addEventListener('load', initPasskeyPicker);

try {
    module.exports = {
        initPasskeyPicker,
    };
} catch (_) {}
