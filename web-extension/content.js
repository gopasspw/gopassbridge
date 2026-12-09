'use strict';

const inputEventNames = ['click', 'focus', 'keypress', 'keydown', 'keyup', 'input', 'blur', 'change'],
    loginInputIds = [
        'username',
        'user_name',
        'userid',
        'user_id',
        'user',
        'login',
        'email',
        'mail',
        'login_field',
        'login-form-username',
    ],
    ignorePasswordIds = ['signup_minireg_password'],
    loginInputTypes = ['email', 'text'],
    loginInputTypesString = `${loginInputTypes.map((string) => `input[type=${string}]`).join(',')},input:not([type])`;

function exactMatch(property, string) {
    const idstr = `[${property}=${string}]`;
    return `${loginInputTypes.map((string) => `input[type=${string}]${idstr}`).join(',')},input:not([type])${idstr}`;
}

function partialMatch(property, string) {
    const idstr = `[${property}*=${string}]`;
    return `${loginInputTypes.map((string) => `input[type=${string}]${idstr}`).join(',')},input:not([type])${idstr}`;
}

const exactLoginInputIdString = loginInputIds.map(exactMatch.bind(null, 'id')).join(','),
    partialLoginInputIdString = loginInputIds.map(partialMatch.bind(null, 'id')).join(','),
    exactLoginInputNameString = loginInputIds.map(exactMatch.bind(null, 'name')).join(','),
    partialLoginInputNameString = loginInputIds.map(partialMatch.bind(null, 'name')).join(','),
    allLoginInputStrings = [
        exactLoginInputIdString,
        partialLoginInputIdString,
        exactLoginInputNameString,
        partialLoginInputNameString,
        loginInputTypesString,
    ],
    allLoginInputStringsJoined = allLoginInputStrings.join(','),
    namedLoginInputStringsJoined = allLoginInputStrings.filter((s) => s !== loginInputTypesString).join(','),
    notFillableInputTypes = ['password', 'hidden', 'submit', 'button', 'reset', 'image', 'checkbox', 'radio', 'file'];

function isVisible(element) {
    const elementStyle = window.getComputedStyle(element);
    if (element.offsetWidth < 30) {
        return false;
    }
    if (element.offsetHeight < 10) {
        return false;
    }
    return elementStyle.visibility !== 'hidden';
}

function selectFocusedElement(parent) {
    if (
        parent.body === parent.activeElement ||
        parent.activeElement.tagName === 'IFRAME' ||
        parent.activeElement.tagName === 'FRAME'
    ) {
        let focusedElement = null;
        parent.querySelectorAll('iframe,frame').forEach((iframe) => {
            if (iframe.src.startsWith(window.location.origin)) {
                const focused = selectFocusedElement(iframe.contentWindow.document);
                if (focused) {
                    focusedElement = focused;
                }
            }
        });
        return focusedElement;
    } else {
        return parent.activeElement;
    }
}

function selectVisibleElements(selector) {
    const visibleElements = [];

    document.querySelectorAll(selector).forEach((element) => {
        if (isVisible(element)) {
            visibleElements.push(element);
        }
    });

    document.querySelectorAll('iframe,frame').forEach((iframe) => {
        if (iframe.src.startsWith(window.location.origin)) {
            iframe.contentWindow.document.body.querySelectorAll(selector).forEach((element) => {
                if (isVisible(element)) {
                    visibleElements.push(element);
                }
            });
        }
    });

    return visibleElements;
}

function selectFirstVisiblePasswordElement(selector) {
    for (const element of selectVisibleElements(selector)) {
        if (
            ignorePasswordIds.every((ignore) => {
                return element.id !== ignore;
            })
        ) {
            return element;
        }
    }

    return null;
}

function selectFirstVisibleFormElement(form, selector, afterTabInd) {
    for (const element of selectVisibleElements(selector)) {
        if (element && form === element.form && (afterTabInd === undefined || element.tabIndex > afterTabInd)) {
            return element;
        }
    }

    return null;
}

function updateElement(element, newValue) {
    if (!newValue.length) {
        return false;
    }
    element.setAttribute('value', newValue);
    element.value = newValue;

    inputEventNames.forEach((name) => {
        element.dispatchEvent(new Event(name, { bubbles: true }));
        // Some sites clear the fields on certain events, refill to make sure that values are in the field are set
        element.setAttribute('value', newValue);
        element.value = newValue;
    });
    return true;
}

function getLoginInputFromPasswordInputForm(passwordInputForm) {
    for (const loginInput of allLoginInputStrings) {
        const element = selectFirstVisibleFormElement(passwordInputForm, loginInput);
        if (element) return element;
    }
}

function _determineFieldsFromFocusedInput(focusedInput) {
    let passwordInput, loginInput;
    if (focusedInput.type === 'password') {
        passwordInput = focusedInput;
    } else if (focusedInput.matches(allLoginInputStringsJoined)) {
        passwordInput =
            selectFirstVisibleFormElement(focusedInput.form, 'input[type=password]', focusedInput.tabIndex) ||
            selectFirstVisibleFormElement(focusedInput.form, 'input[type=password]');
        if (passwordInput) {
            // Prefer a field named like a login over a focused generic text field (e.g. "account").
            const namedInput = getLoginInputFromPasswordInputForm(passwordInput.form);
            loginInput =
                !focusedInput.matches(namedLoginInputStringsJoined) && namedInput?.matches(namedLoginInputStringsJoined)
                    ? namedInput
                    : focusedInput;
        }
    }
    return { passwordInput, loginInput };
}

function getInputFieldsFromFocus() {
    const focusedInput = selectFocusedElement(document);
    if (focusedInput && focusedInput.tagName === 'INPUT') {
        return _determineFieldsFromFocusedInput(focusedInput);
    }
    return {
        loginInput: undefined,
        passwordInput: undefined,
    };
}

function _getInputFieldsFromPasswordInput(passwordInput) {
    const loginInput = getLoginInputFromPasswordInputForm(passwordInput.form);
    if (loginInput && loginInput.tabIndex > passwordInput.tabIndex) {
        const matchingPasswordInput = selectFirstVisibleFormElement(
            loginInput.form,
            'input[type=password]',
            loginInput.tabIndex
        );
        passwordInput = matchingPasswordInput || passwordInput;
    }
    return { login: loginInput, password: passwordInput };
}

function getInputFields() {
    const focusedInputs = getInputFieldsFromFocus();
    const loginInput = focusedInputs.loginInput;
    const passwordInput = focusedInputs.passwordInput || selectFirstVisiblePasswordElement('input[type=password]');

    if (passwordInput?.form && !focusedInputs.loginInput) {
        return _getInputFieldsFromPasswordInput(passwordInput);
    }

    return {
        login: loginInput,
        password: passwordInput,
    };
}

function markElement(element) {
    element.style.border = '3px solid blue';
}

function markLoginFields() {
    const inputs = getInputFields();
    if (inputs.login) {
        markElement(inputs.login);
    }
    if (inputs.password) {
        markElement(inputs.password);
    }
}

function fillFieldsByName(form, fields) {
    const filled = new Set();
    for (const [key, value] of Object.entries(fields)) {
        const name = key.toLowerCase();
        const input = selectVisibleElements('input').find(
            (element) =>
                element.form === form &&
                !notFillableInputTypes.includes(element.type) &&
                (element.name.toLowerCase() === name || element.id.toLowerCase() === name)
        );
        if (input && updateElement(input, value)) {
            filled.add(input);
        }
    }
    return filled;
}

function updateInputFields(login, password, fields = {}) {
    const inputs = getInputFields();
    // Entry keys like `account: myaccount` fill the login form input with that name or id.
    const filled = inputs.password?.form ? fillFieldsByName(inputs.password.form, fields) : new Set();
    if (inputs.login && login && !filled.has(inputs.login)) {
        updateElement(inputs.login, login);
    }
    if (inputs.password) {
        updateElement(inputs.password, password);
    }
}

function tryLogIn() {
    const passwortInputs = selectVisibleElements('input[type=password]');
    if (passwortInputs.length > 1) {
        passwortInputs[1].select();
    } else {
        window.requestAnimationFrame(() => {
            if (passwortInputs.length === 1 && passwortInputs[0].form) {
                const submitButton = selectFirstVisibleFormElement(passwortInputs[0].form, '[type=submit]');
                if (submitButton) {
                    submitButton.click();
                }
            }
        });
    }
}

function processMessage(message) {
    switch (message.type) {
        case 'MARK_LOGIN_FIELDS':
            markLoginFields();
            break;
        case 'FILL_LOGIN_FIELDS':
            updateInputFields(message.login, message.password, message.fields);
            break;
        case 'TRY_LOGIN':
            tryLogIn();
            break;
    }

    return Promise.resolve(true);
}

browser.runtime.onMessage.addListener(processMessage);

console.log('Content script for gopassbridge initialized');

try {
    module.exports = {
        processMessage,
    };
} catch (_) {}
