'use strict';

let savingIndicatorTimeout;

function resetSettings() {
    browser.storage.sync.clear().then(getSettings).then(resetViewState, logError).then(_showSavingIndicator);
}

function init() {
    const clearButton = document.getElementById('clear');
    if (clearButton) {
        clearButton.addEventListener('click', resetSettings);
    }

    return getSettings().then((settings) => {
        const checkboxes = document.querySelectorAll('input[type=checkbox]');
        checkboxes.forEach((checkbox) => {
            checkbox.addEventListener('change', _onCheckboxChange);
        });

        const textinputs = document.querySelectorAll('input[type=text]');
        textinputs.forEach((textinput) => {
            textinput.addEventListener('input', _onTextinputChange);
        });

        resetViewState(settings);
        console.log('Options initialized');
    }, logError);
}

function resetViewState(settings) {
    _setCheckboxes(settings);
    _setTextinputs(settings);
    _updatePasskeyAvailability();
    console.log('Options view set to settings.');
}

function _disablePasskeysOption(checkbox) {
    checkbox.checked = false;
    checkbox.disabled = true;
    const label = checkbox.closest('label');
    if (label) {
        label.title = browser.i18n.getMessage('optionsUsePasskeysUnsupportedTitle');
        label.classList.add('disabled');
    }
}

function _updatePasskeyAvailability() {
    const checkbox = document.getElementById('usepasskeys');
    if (checkbox && !browser.scripting?.registerContentScripts) {
        _disablePasskeysOption(checkbox);
    }
}

function _setCheckboxes(result) {
    Object.keys(result).forEach((key) => {
        const checkbox = document.getElementById(key);
        if (checkbox) {
            checkbox.checked = !!result[key];
        }
    });
}

function _onCheckboxChange(event) {
    const { id, checked } = event.target;
    if (id === 'usepasskeys' && checked) {
        return _saveSetting(id, true)
            .then(() => browser.runtime.sendMessage({ type: 'SYNC_PASSKEY_SCRIPTS' }))
            .then((supported) => {
                if (supported === false) {
                    _disablePasskeysOption(event.target);
                    return _saveSetting(id, false);
                }
            })
            .catch(logError);
    }
    return _saveSetting(id, checked);
}

function _saveSetting(id, value) {
    const update = {};
    update[id] = value;
    return browser.storage.sync.set(update).then(_showSavingIndicator);
}

function _setTextinputs(result) {
    Object.keys(result).forEach((key) => {
        const textinput = document.getElementById(key);
        if (textinput) {
            textinput.value = result[key];
        }
    });
}

function _onTextinputChange(event) {
    _saveSetting(event.target.id, event.target.value);
}

function _showSavingIndicator() {
    const indicator = document.getElementById('savingindicator');
    indicator.classList.add('saved');
    if (savingIndicatorTimeout) {
        clearTimeout(savingIndicatorTimeout);
    }
    savingIndicatorTimeout = setTimeout(() => {
        indicator.classList.remove('saved');
    }, 1000);
}

window.addEventListener('load', init);

try {
    module.exports = {
        init,
        _onTextinputChange,
        _showSavingIndicator,
    };
} catch (_) {}
