
function t(key, fallback) {
    return (window.Obsidianscout && typeof Obsidianscout.t === 'function') ? Obsidianscout.t(key, fallback) : fallback;
}

/**
 * Where to go after signing in: back to the page that sent the user here (`?next=/scout?...`, same site only), or the
 * dashboard. Signing in also lets entries that were waiting on an expired sign-in upload again.
 */
function postLoginDestination() {
    try {
        localStorage.removeItem("obsidianscout:upload_sign_in_needed");
    } catch (e) { /* ignore */ }
    try {
        const next = new URLSearchParams(window.location.search).get("next");
        if (next && /^\/(?![/\\])/.test(next) && !/^\/(login|index)?(\?|$)/.test(next)) {
            const url = new URL(next, window.location.origin);
            if (url.origin === window.location.origin) return url.pathname + url.search + url.hash;
        }
    } catch (e) { /* ignore */ }
    return "/dashboard";
}

/**
 * Runs a sign-in request, and if the server asks for a security check (HTTP 428 with a proof-of-work challenge),
 * solves it and sends the request again with the answer.
 */
async function withSecurityCheck(send) {
    try {
        return await send({});
    } catch (error) {
        if (error && error.status === 428 && error.data && error.data.challenge) {
            Obsidianscout.showToast(t('login.security_check', 'Running a quick security check...'), "info");
            const { solveChallenge, CHALLENGE_HEADER } = await import("/js/security/pow.js");
            const answer = await solveChallenge(error.data.challenge);
            return await send({ [CHALLENGE_HEADER]: answer });
        }
        throw error;
    }
}

document.addEventListener("DOMContentLoaded", () => {
    Obsidianscout.initTheme();
    const loginForm = document.getElementById("login-form");
    const loginButton = document.getElementById("login-submit");
    const registerForm = document.getElementById("register-form");
    const registerButton = document.getElementById("register-submit");

    // Tab switching
    const tabs = document.querySelectorAll("#auth-tabs .tab");
    const loginPanel = document.getElementById("login-panel");
    const registerPanel = document.getElementById("register-panel");

    function switchTab(targetTab) {
        tabs.forEach((t) => {
            if (t.dataset.tab === targetTab) {
                t.classList.add("active");
            } else {
                t.classList.remove("active");
            }
        });
        if (targetTab === "register") {
            loginPanel.classList.add("hidden");
            loginPanel.hidden = true;
            registerPanel.classList.remove("hidden");
            registerPanel.hidden = false;
        } else {
            loginPanel.classList.remove("hidden");
            loginPanel.hidden = false;
            registerPanel.classList.add("hidden");
            registerPanel.hidden = true;
        }
    }

    tabs.forEach((tab) => {
        tab.addEventListener("click", () => {
            switchTab(tab.dataset.tab);
        });
    });

    // Check URL parameters or hash to open register tab directly
    try {
        const urlParams = new URLSearchParams(window.location.search);
        const modeParam = (urlParams.get("mode") || urlParams.get("tab") || urlParams.get("action") || "").toLowerCase();
        const hash = window.location.hash.toLowerCase();
        if (["register", "signup", "create", "create-account", "new"].includes(modeParam) || ["#register", "#signup", "#create", "#create-account"].includes(hash)) {
            switchTab("register");
        }
    } catch (e) {
        console.warn("Error parsing URL tab parameter:", e);
    }

    // Login
    loginForm.addEventListener("submit", async (event) => {
        event.preventDefault();

        const usernameInput = document.getElementById("username");
        const teamNumberInput = document.getElementById("teamNumber");
        const passwordInput = document.getElementById("password");

        const username = usernameInput ? usernameInput.value.trim() : "";
        const teamNumber = teamNumberInput ? parseInt(teamNumberInput.value, 10) : NaN;
        const program = document.getElementById("login-program") ? document.getElementById("login-program").value : "FRC";
        const password = passwordInput ? passwordInput.value : "";
        const keepMeLoggedIn = document.getElementById("keepMeLoggedIn") ? document.getElementById("keepMeLoggedIn").checked : false;

        if (!username || !password || isNaN(teamNumber) || teamNumber < 0) {
            Obsidianscout.showToast(t('login.fill_required_fields', "Please fill in all required fields."), "error");
            return;
        }

        Obsidianscout.setButtonLoading(loginButton, true, t('login.signing_in', 'Signing in...'));

        try {
            const loginResponse = await withSecurityCheck((headers) => Obsidianscout.request("/api/auth/login", {
                method: "POST",
                headers,
                json: {
                    username,
                    teamNumber,
                    program,
                    password,
                    keepMeLoggedIn
                }
            }));
            await Obsidianscout.resetCachesForUser(loginResponse);
            await handlePostLoginPasskeyCheck();
        } catch (error) {
            Obsidianscout.showToast(error.message || "Sign in failed", "error");
        } finally {
            Obsidianscout.setButtonLoading(loginButton, false);
        }
    });

    // Passkey Login
    const passkeyLoginBtn = document.getElementById("passkey-login-btn");
    if (passkeyLoginBtn) {
        if (!window.PublicKeyCredential) {
            passkeyLoginBtn.style.display = "none";
            const divider = document.getElementById("passkey-divider");
            if (divider) divider.style.display = "none";
        } else {
            passkeyLoginBtn.addEventListener("click", async () => {
                Obsidianscout.setButtonLoading(passkeyLoginBtn, true, t('login.authenticating_passkey', 'Authenticating...'));
                try {
                    const username = document.getElementById("username") ? document.getElementById("username").value.trim() : "";
                    const teamNumRaw = document.getElementById("teamNumber") ? document.getElementById("teamNumber").value.trim() : "";
                    const teamNumber = teamNumRaw ? parseInt(teamNumRaw, 10) : null;
                    const program = document.getElementById("login-program") ? document.getElementById("login-program").value : "FRC";
                    const keepMeLoggedIn = document.getElementById("keepMeLoggedIn") ? document.getElementById("keepMeLoggedIn").checked : false;

                    // 1. Get options from server
                    const options = await Obsidianscout.request("/api/auth/passkey/authenticate/begin", {
                        method: "POST",
                        json: {
                            username: username || null,
                            teamNumber: teamNumber !== null && !isNaN(teamNumber) && teamNumber >= 0 ? teamNumber : null,
                            program: program || "FRC"
                        }
                    });

                    // Format publicKey credential request options
                    const publicKey = {
                        challenge: base64UrlToUint8Array(options.challenge),
                        timeout: options.timeout || 60000,
                        rpId: options.rpId,
                        userVerification: options.userVerification || "preferred"
                    };

                    if (options.allowCredentials && options.allowCredentials.length > 0) {
                        publicKey.allowCredentials = options.allowCredentials.map(c => ({
                            type: "public-key",
                            id: base64UrlToUint8Array(c.id)
                        }));
                    }

                    const credential = await navigator.credentials.get({ publicKey });
                    if (!credential) {
                        throw new Error("No credential returned");
                    }

                    const finishPayload = {
                        credentialId: credential.id,
                        clientDataJSON: arrayBufferToBase64Url(credential.response.clientDataJSON),
                        authenticatorData: arrayBufferToBase64Url(credential.response.authenticatorData),
                        signature: arrayBufferToBase64Url(credential.response.signature),
                        userHandle: credential.response.userHandle ? arrayBufferToBase64Url(credential.response.userHandle) : null,
                        keepMeLoggedIn: keepMeLoggedIn
                    };

                    const loginResponse = await Obsidianscout.request("/api/auth/passkey/authenticate/finish", {
                        method: "POST",
                        json: finishPayload
                    });
                    await Obsidianscout.resetCachesForUser(loginResponse);

                    window.location.href = postLoginDestination();
                } catch (err) {
                    if (err.name !== "NotAllowedError") {
                        console.error("Passkey auth error:", err);
                        Obsidianscout.showToast(err.message || "Passkey authentication failed", "error");
                    }
                } finally {
                    Obsidianscout.setButtonLoading(passkeyLoginBtn, false);
                }
            });
        }
    }

    // Helper functions for WebAuthn Base64URL conversions
    function base64UrlToUint8Array(base64Url) {
        const padding = '='.repeat((4 - (base64Url.length % 4)) % 4);
        const base64 = (base64Url + padding).replace(/-/g, '+').replace(/_/g, '/');
        const raw = window.atob(base64);
        const output = new Uint8Array(raw.length);
        for (let i = 0; i < raw.length; ++i) {
            output[i] = raw.charCodeAt(i);
        }
        return output;
    }

    function arrayBufferToBase64Url(buffer) {
        const bytes = new Uint8Array(buffer);
        let binary = '';
        for (let i = 0; i < bytes.byteLength; i++) {
            binary += String.fromCharCode(bytes[i]);
        }
        return window.btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=/g, '');
    }

    function getDefaultDeviceName() {
        const ua = navigator.userAgent || "";
        let os = "Device";
        if (/iPhone/i.test(ua)) os = "iPhone";
        else if (/iPad/i.test(ua)) os = "iPad";
        else if (/Android/i.test(ua)) os = "Android Device";
        else if (/Macintosh|Mac OS/i.test(ua)) os = "Mac";
        else if (/Windows/i.test(ua)) os = "Windows PC";
        else if (/CrOS/i.test(ua)) os = "Chromebook";
        else if (/Linux/i.test(ua)) os = "Linux PC";

        let browser = "";
        if (/Edg\//i.test(ua)) browser = "Edge";
        else if (/OPR\//i.test(ua) || /Opera/i.test(ua)) browser = "Opera";
        else if (/SamsungBrowser/i.test(ua)) browser = "Samsung Internet";
        else if (/Chrome/i.test(ua) && !/Chromium/i.test(ua)) browser = "Chrome";
        else if (/Firefox/i.test(ua)) browser = "Firefox";
        else if (/Safari/i.test(ua) && !/Chrome/i.test(ua)) browser = "Safari";

        if (browser) {
            return `${os} (${browser})`;
        }
        return os;
    }

    const PASSKEY_DISMISSED_KEY = "obsidianscout_passkey_prompt_dismissed";

    async function promptPasskeyEnrollment() {
        return new Promise((resolve) => {
            let backdrop = document.getElementById("passkey-enroll-modal-backdrop");
            if (!backdrop) {
                backdrop = document.createElement("div");
                backdrop.id = "passkey-enroll-modal-backdrop";
                backdrop.className = "modal-backdrop";
                document.body.appendChild(backdrop);
            }

            const defaultDevice = getDefaultDeviceName();

            backdrop.innerHTML = `
                <div class="modal-container" style="max-width: 460px;">
                    <div class="modal-header">
                        <div style="display: flex; align-items: center; gap: 10px;">
                            <div style="background: rgba(99, 102, 241, 0.15); color: var(--primary, #6366f1); width: 36px; height: 36px; border-radius: var(--radius); display: flex; align-items: center; justify-content: center;">
                                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                    <circle cx="12" cy="12" r="3"></circle>
                                    <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
                                </svg>
                            </div>
                            <h3 class="modal-title" style="font-size: 1.15rem;">Set up a Passkey</h3>
                        </div>
                        <button class="modal-close" id="passkey-prompt-close-btn">&times;</button>
                    </div>
                    <div class="modal-body">
                        <p style="color: var(--text-muted, #94a3b8); font-size: 0.95rem; line-height: 1.5; margin-bottom: 16px;">
                            Sign in faster and more securely next time using Windows Hello, Touch ID, Face ID, or your security key instead of entering your password.
                        </p>
                        <div class="field" style="margin-bottom: 8px;">
                            <label for="passkey-prompt-name" style="font-size: 0.85rem; font-weight: 600; margin-bottom: 6px; display: block;">Device Name</label>
                            <input id="passkey-prompt-name" type="text" value="${defaultDevice}" style="width: 100%; box-sizing: border-box;" />
                        </div>
                    </div>
                    <div class="modal-footer" style="display: flex; justify-content: flex-end; gap: 10px; margin-top: 24px;">
                        <button class="btn ghost" id="passkey-prompt-skip-btn" type="button">Not Now</button>
                        <button class="btn" id="passkey-prompt-add-btn" type="button" style="display: flex; align-items: center; gap: 8px;">
                            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                                <circle cx="12" cy="12" r="3"></circle>
                                <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1 0 2.83 2 2 0 0 1-2.83 0l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-2 2 2 2 0 0 1-2-2v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83 0 2 2 0 0 1 0-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1-2-2 2 2 0 0 1 2-2h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 0-2.83 2 2 0 0 1 2.83 0l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 2-2 2 2 0 0 1 2 2v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 0 2 2 0 0 1 0 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 2 2 2 2 0 0 1-2 2h-.09a1.65 1.65 0 0 0-1.51 1z"></path>
                            </svg>
                            <span>Add Passkey</span>
                        </button>
                    </div>
                </div>
            `;

            const closeDialog = (dismissedPermanently = false) => {
                if (dismissedPermanently) {
                    try {
                        localStorage.setItem(PASSKEY_DISMISSED_KEY, "true");
                    } catch (e) {
                        console.warn("Could not save passkey dismissal to localStorage:", e);
                    }
                }
                backdrop.classList.remove("show");
                setTimeout(() => {
                    if (backdrop.parentElement) backdrop.parentElement.removeChild(backdrop);
                    resolve();
                }, 200);
            };

            const closeBtn = backdrop.querySelector("#passkey-prompt-close-btn");
            const skipBtn = backdrop.querySelector("#passkey-prompt-skip-btn");
            const addBtn = backdrop.querySelector("#passkey-prompt-add-btn");
            const nameInput = backdrop.querySelector("#passkey-prompt-name");

            if (closeBtn) {
                closeBtn.addEventListener("click", () => closeDialog(false));
            }
            if (skipBtn) {
                skipBtn.addEventListener("click", () => closeDialog(true));
            }

            if (addBtn) {
                addBtn.addEventListener("click", async () => {
                    const friendlyName = (nameInput && nameInput.value.trim()) || defaultDevice;
                    Obsidianscout.setButtonLoading(addBtn, true, "Registering...");
                    try {
                        const options = await Obsidianscout.request("/api/auth/passkey/register/begin", {
                            method: "POST"
                        });

                        const publicKey = {
                            challenge: base64UrlToUint8Array(options.challenge),
                            rp: options.rp,
                            user: {
                                id: base64UrlToUint8Array(options.user.id),
                                name: options.user.name,
                                displayName: options.user.displayName
                            },
                            pubKeyCredParams: options.pubKeyCredParams,
                            timeout: options.timeout || 60000,
                            attestation: options.attestation || "none",
                            authenticatorSelection: options.authenticatorSelection || {}
                        };

                        if (options.excludeCredentials && options.excludeCredentials.length > 0) {
                            publicKey.excludeCredentials = options.excludeCredentials.map(c => ({
                                type: "public-key",
                                id: base64UrlToUint8Array(c.id),
                                transports: c.transports
                            }));
                        }

                        const credential = await navigator.credentials.create({ publicKey });
                        if (!credential) {
                            throw new Error("No credential was created");
                        }

                        const finishPayload = {
                            credentialId: credential.id,
                            clientDataJSON: arrayBufferToBase64Url(credential.response.clientDataJSON),
                            attestationObject: arrayBufferToBase64Url(credential.response.attestationObject),
                            friendlyName: friendlyName
                        };

                        await Obsidianscout.request("/api/auth/passkey/register/finish", {
                            method: "POST",
                            json: finishPayload
                        });

                        Obsidianscout.showToast("Passkey added successfully!", "success");
                        closeDialog(false);
                    } catch (err) {
                        if (err.name !== "NotAllowedError") {
                            console.error("Passkey registration error:", err);
                            Obsidianscout.showToast(err.message || "Failed to register passkey", "error");
                        }
                        Obsidianscout.setButtonLoading(addBtn, false);
                    }
                });
            }

            backdrop.classList.add("show");
        });
    }

    async function handlePostLoginPasskeyCheck() {
        try {
            if (!window.PublicKeyCredential) {
                window.location.href = postLoginDestination();
                return;
            }

            const dismissed = localStorage.getItem(PASSKEY_DISMISSED_KEY);
            if (dismissed === "true") {
                window.location.href = postLoginDestination();
                return;
            }

            // Check if user already has credentials registered
            const credentials = await Obsidianscout.request("/api/auth/passkey/credentials");
            if (Array.isArray(credentials) && credentials.length > 0) {
                // User already has passkeys registered
                window.location.href = postLoginDestination();
                return;
            }

            // Prompt user to enroll passkey
            await promptPasskeyEnrollment();
            window.location.href = postLoginDestination();
        } catch (e) {
            console.warn("Passkey check failed, continuing to dashboard:", e);
            window.location.href = postLoginDestination();
        }
    }

    // Servers can turn FTC off. Picking it then greys out the rest of the form and says why; the server refuses it too.
    const showFtcOff = (programId, forSignIn) => {
        const program = document.getElementById(programId);
        const field = program.closest(".field");
        const notice = document.createElement("div");
        notice.className = "ftc-off-notice";
        notice.setAttribute("role", "status");
        const text = document.createElement("p");
        text.textContent = t("login.ftc_off", "FTC scouting isn't offered on this server at this time. You can still use ObsidianScout for FTC by hosting your own copy.");
        const link = document.createElement("a");
        link.href = "https://github.com/steveandjeff999/Obsidianscout-Java";
        link.target = "_blank";
        link.rel = "noopener";
        link.textContent = t("login.ftc_off_self_host", "How to host your own");
        notice.append(text, link);
        let allowed = false;
        const update = () => {
            const off = program.value === "FTC" && !allowed;
            notice.classList.toggle("hidden", !off);
            for (const part of field.parentElement.children) {
                if (part === field || part === notice) continue;
                part.inert = off;
                part.classList.toggle("ftc-off-part", off);
            }
        };
        if (forSignIn) {
            // Superadmins keep access on any team, so they can turn FTC back on.
            const superadmin = document.createElement("button");
            superadmin.type = "button";
            superadmin.className = "link-button";
            superadmin.textContent = t("login.ftc_off_superadmin", "Superadmin sign-in");
            superadmin.addEventListener("click", () => {
                allowed = true;
                update();
                document.getElementById("username").focus();
            });
            notice.append(" · ", superadmin);
        }
        field.after(notice);
        program.addEventListener("change", () => {
            allowed = false;
            update();
        });
        update();
    };
    Obsidianscout.request("/api/auth/status", { noCache: true }).then((status) => {
        if (status?.ftc !== false) return;
        showFtcOff("login-program", true);
        showFtcOff("reg-program", false);
    }).catch(() => {}); // the server still refuses FTC by itself

    const ageCheck = import("/js/base/age-check.js");
    ageCheck.catch(() => {}); // reported when the form is sent
    const ageNotice = document.getElementById("register-age-notice");
    const ageHelp = document.getElementById("register-age-help");
    const showAgeBlock = async () => {
        ageNotice.hidden = false;
        if (!ageHelp.firstChild) {
            const { ageBlockHelp } = await import("/js/components/age-block.js");
            if (!ageHelp.firstChild) {
                ageHelp.append(ageBlockHelp("signup", () => {
                    ageNotice.hidden = true;
                    ageHelp.hidden = true;
                    document.getElementById("reg-birth-date").value = "";
                    Obsidianscout.showToast(t('age_block.done', "Reactivated. Enter your birth date and try again."), "success");
                }));
            }
        }
        ageHelp.hidden = false;
    };

    // Register
    registerForm.addEventListener("submit", async (event) => {
        event.preventDefault();
        const birthDate = document.getElementById("reg-birth-date").value;
        const termsBox = document.getElementById("reg-terms");
        if (!birthDate) {
            Obsidianscout.showToast(t('register.birth_date_missing', "Enter your birth date"), "error");
            return;
        }
        let oldEnough;
        Obsidianscout.setButtonLoading(registerButton, true, t('login.registering', 'Registering...'));
        try {
            // Nothing else on the form is sent until this has passed.
            oldEnough = await (await ageCheck).passesAgeCheck("signup", birthDate, async (date) =>
                (await Obsidianscout.request("/api/auth/age-check", { method: "POST", json: { birthDate: date } })).passed === true);
        } catch (e) {
            Obsidianscout.showToast(e?.status === 400 ? e.message : t('terms.accept_failed', "That didn't save. Check your connection and try again."), "error");
            return;
        } finally {
            Obsidianscout.setButtonLoading(registerButton, false);
        }
        if (!oldEnough) {
            showAgeBlock().catch((e) => console.warn("[Register] Could not show the reactivation form:", e));
            return;
        }
        ageNotice.hidden = true;
        ageHelp.hidden = true;
        if (!termsBox.checked) {
            Obsidianscout.showToast(t('register.terms_required', "Please agree to the Terms of Service and Privacy Policy"), "error");
            return;
        }
        Obsidianscout.setButtonLoading(registerButton, true, t('login.registering', 'Registering...'));

        const username = document.getElementById("reg-username").value.trim();
        const email = document.getElementById("reg-email").value.trim();
        const teamNumber = parseInt(document.getElementById("reg-team").value, 10);
        const program = document.getElementById("reg-program").value;
        const password = document.getElementById("reg-password").value;
        const confirm = document.getElementById("reg-confirm").value;
        const role = document.getElementById("reg-role").value;
        const keepMeLoggedIn = document.getElementById("reg-keepMeLoggedIn").checked;

        if (!username) {
            Obsidianscout.showToast(t('login.enter_username', "Please enter a username"), "error");
            Obsidianscout.setButtonLoading(registerButton, false);
            return;
        }

        if (!password || password.length < 8) {
            Obsidianscout.showToast(t('login.password_too_short', "Password must be at least 8 characters long"), "error");
            Obsidianscout.setButtonLoading(registerButton, false);
            return;
        }

        if (password !== confirm) {
            Obsidianscout.showToast(t('login.passwords_dont_match', "Passwords do not match"), "error");
            Obsidianscout.setButtonLoading(registerButton, false);
            return;
        }

        if (teamNumber <= 0 || isNaN(teamNumber)) {
            Obsidianscout.showToast(t('login.valid_team_number', "Enter a valid team number"), "error");
            Obsidianscout.setButtonLoading(registerButton, false);
            return;
        }

        const lockedNotice = document.getElementById("register-locked-notice");
        if (lockedNotice) {
            lockedNotice.style.display = "none";
            lockedNotice.classList.add("hidden");
        }

        try {
            const loginResponse = await Obsidianscout.request("/api/auth/register", {
                method: "POST",
                json: {
                    username,
                    email,
                    teamNumber,
                    program,
                    password,
                    role,
                    keepMeLoggedIn,
                    birthDate,
                    acceptedTermsVersion: termsBox.dataset.termsVersion,
                    adminApprovalCode: document.getElementById("reg-admin-code").value.trim() || null
                }
            });
            await Obsidianscout.resetCachesForUser(loginResponse);
            Obsidianscout.showToast("Account created!", "success");
            window.location.href = postLoginDestination();
        } catch (error) {
            const errorMsg = error.message || "Registration failed";
            const contact = error.data?.errorCode === "ADMIN_APPROVAL_NEEDED"
                ? { href: "/contact", text: t('login.contact_us', "Contact Us") }
                : null;
            Obsidianscout.showToast(errorMsg, "error", contact);
            if (lockedNotice && (errorMsg.toLowerCase().includes("locked") || error.status === 403)) {
                lockedNotice.style.display = "block";
                lockedNotice.classList.remove("hidden");
            }
        } finally {
            Obsidianscout.setButtonLoading(registerButton, false);
        }
    });

    // Forgot password panel switching
    const forgotLink = document.getElementById("forgot-password-link");
    const forgotPanel = document.getElementById("forgot-password-panel");
    const forgotForm = document.getElementById("forgot-password-form");
    const forgotSubmit = document.getElementById("forgot-submit");
    const forgotBack = document.getElementById("forgot-back-to-login");
    const authTabs = document.getElementById("auth-tabs");

    // Forgot password tab switching elements
    const forgotTabs = document.querySelectorAll("#forgot-tabs .tab");
    const forgotEmailField = document.getElementById("forgot-email-field");
    const forgotCredentialsFields = document.getElementById("forgot-credentials-fields");
    const forgotNotice = document.getElementById("forgot-notice");
    const forgotEmailInput = document.getElementById("forgot-email");
    const forgotUsernameInput = document.getElementById("forgot-username");
    const forgotTeamInput = document.getElementById("forgot-team");
    let activeForgotTab = "email"; // default

    if (forgotTabs.length > 0) {
        forgotTabs.forEach((tab) => {
            tab.addEventListener("click", () => {
                forgotTabs.forEach((t) => t.classList.remove("active"));
                tab.classList.add("active");
                activeForgotTab = tab.dataset.tab;

                if (activeForgotTab === "email") {
                    forgotEmailField.classList.remove("hidden");
                    forgotEmailField.hidden = false;
                    forgotEmailInput.required = true;

                    forgotCredentialsFields.classList.add("hidden");
                    forgotCredentialsFields.hidden = true;
                    forgotUsernameInput.required = false;
                    forgotTeamInput.required = false;

                    forgotNotice.textContent = t('login.enter_email', "Enter your registered email address. We will send you a link to reset your password.");
                } else {
                    forgotEmailField.classList.add("hidden");
                    forgotEmailField.hidden = true;
                    forgotEmailInput.required = false;

                    forgotCredentialsFields.classList.remove("hidden");
                    forgotCredentialsFields.hidden = false;
                    forgotUsernameInput.required = true;
                    forgotTeamInput.required = true;

                    forgotNotice.textContent = t('login.enter_username_team', "Enter your username and team number. If your account has a registered email, we will send you a password reset link.");
                }
            });
        });
    }

    if (forgotLink && forgotPanel && forgotBack && authTabs) {
        forgotLink.addEventListener("click", (e) => {
            e.preventDefault();
            loginPanel.classList.add("hidden");
            loginPanel.hidden = true;
            registerPanel.classList.add("hidden");
            registerPanel.hidden = true;
            authTabs.classList.add("hidden");
            authTabs.hidden = true;

            forgotPanel.classList.remove("hidden");
            forgotPanel.hidden = false;

            // Reset forgot password tab to email tab
            if (forgotTabs.length > 0) {
                forgotTabs[0].click();
            }
        });

        forgotBack.addEventListener("click", () => {
            forgotPanel.classList.add("hidden");
            forgotPanel.hidden = true;
            authTabs.classList.remove("hidden");
            authTabs.hidden = false;

            // default back to login tab
            tabs.forEach((t) => t.classList.remove("active"));
            tabs[0].classList.add("active");
            loginPanel.classList.remove("hidden");
            loginPanel.hidden = false;
        });
    }

    if (forgotForm && forgotSubmit) {
        forgotForm.addEventListener("submit", async (e) => {
            e.preventDefault();
            Obsidianscout.setButtonLoading(forgotSubmit, true, "Sending...");

            const payload = {};
            if (activeForgotTab === "email") {
                const email = forgotEmailInput.value.trim();
                if (!email) {
                    Obsidianscout.showToast("Email address is required", "error");
                    Obsidianscout.setButtonLoading(forgotSubmit, false);
                    return;
                }
                payload.email = email;
            } else {
                const username = forgotUsernameInput.value.trim();
                const teamNumber = parseInt(forgotTeamInput.value, 10);
                if (!username || isNaN(teamNumber)) {
                    Obsidianscout.showToast("Username and team number are required", "error");
                    Obsidianscout.setButtonLoading(forgotSubmit, false);
                    return;
                }
                payload.username = username;
                payload.teamNumber = teamNumber;
            }

            try {
                const response = await Obsidianscout.request("/api/auth/forgot-password", {
                    method: "POST",
                    json: payload
                });
                Obsidianscout.showToast(response.message || "Reset link sent successfully", "success");
                
                // Switch back to login
                forgotPanel.classList.add("hidden");
                forgotPanel.hidden = true;
                authTabs.classList.remove("hidden");
                authTabs.hidden = false;
                tabs.forEach((t) => t.classList.remove("active"));
                tabs[0].classList.add("active");
                loginPanel.classList.remove("hidden");
                loginPanel.hidden = false;
            } catch (error) {
                Obsidianscout.showToast(error.message || "Failed to send reset link", "error");
            } finally {
                Obsidianscout.setButtonLoading(forgotSubmit, false);
            }
        });
    }

    // Check for existing session in background, validating program type match
    const loginProgramSelect = document.getElementById("login-program");

    async function verifySessionAndRedirect() {
        const loggedIn = await Obsidianscout.checkLoginStatus();
        if (loggedIn) {
            const user = await Obsidianscout.getMe();
            const selectedProgram = loginProgramSelect ? loginProgramSelect.value : "FRC";
            if (user && user.program && selectedProgram && user.program.toUpperCase() !== selectedProgram.toUpperCase()) {
                // Active session program differs from selected program; do not redirect.
                return;
            }
            window.location.href = postLoginDestination();
        }
    }

    verifySessionAndRedirect();

    if (loginProgramSelect) {
        loginProgramSelect.addEventListener("change", () => {
            verifySessionAndRedirect();
        });
    }
});

