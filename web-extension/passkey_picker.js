'use strict';

function initPasskeyPicker() {
    document.title = browser.i18n.getMessage('passkeyPickerTitle');

    const requestId = new URLSearchParams(window.location.search).get('requestId');
    if (!requestId) {
        window.close();
        return Promise.resolve();
    }

    let submitted = false;

    function submitResult(payload) {
        if (submitted) {
            return Promise.resolve();
        }
        submitted = true;
        return browser.runtime
            .sendMessage(Object.assign({ type: 'PASSKEY_PICKER_RESULT', requestId }, payload))
            .catch(() => {})
            .then(() => {
                window.close();
            });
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
            if (!data || !Array.isArray(data.candidates) || data.candidates.length === 0) {
                window.close();
                return;
            }

            document.getElementById('passkey_origin').textContent = data.origin || '';

            const list = document.getElementById('passkey_list');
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
        .catch(() => {
            window.close();
        });
}

window.addEventListener('load', initPasskeyPicker);

try {
    module.exports = {
        initPasskeyPicker,
    };
} catch (_) {}
