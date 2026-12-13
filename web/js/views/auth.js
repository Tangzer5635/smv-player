import {api} from '../api.js';
import {html, raw, render} from '../dom.js';

/**
 * Connexion, création d'un compte (si l'administrateur l'autorise), ou création
 * du compte administrateur au premier lancement (code affiché dans les logs du
 * serveur : `docker compose logs smv`).
 */
export function renderAuth(root, {setupRequired, signupEnabled = false, onDone, mode = 'login'}) {
    const view = setupRequired ? 'setup' : (mode === 'signup' && signupEnabled ? 'signup' : 'login');
    const creating = view !== 'login';
    const subtitle = {setup: 'Première installation', signup: 'Nouveau compte', login: 'Connexion'}[view];
    const submitLabel = {setup: 'Créer le compte', signup: 'Créer mon compte', login: 'Se connecter'}[view];

    render(root, html`<div class="auth">
        <form class="auth-card" data-form autocomplete="on">
            <div class="brand">
                <img src="/icons/icon-192.png" alt="">
                <div><h1>SMV Player</h1><p>${subtitle}</p></div>
            </div>
            ${view === 'setup' ? html`
                <p class="note">Créez le compte qui protégera votre serveur. Le code d'installation est affiché
                    dans les logs : <code>docker compose logs smv</code>.</p>
                <label class="field"><span>Code d'installation</span>
                    <input class="input code-input" name="code" required autocomplete="off" autocapitalize="characters" spellcheck="false">
                </label>` : ''}
            ${view === 'signup' ? html`
                <p class="note">Identifiant de 2 à 32 caractères (lettres, chiffres, . _ - @), mot de passe de 8 caractères minimum.
                    Votre compte est personnel : vous y ajouterez vos propres sources (portail ou liste M3U),
                    vos favoris et votre historique.</p>` : ''}
            <label class="field"><span>Identifiant</span>
                <input class="input" name="username" required autocomplete="username" autocapitalize="off" spellcheck="false"
                    ${creating ? raw('minlength="2" maxlength="32"') : ''}>
            </label>
            <label class="field"><span>Mot de passe</span>
                <input class="input" name="password" type="password" required autocomplete="${creating ? 'new-password' : 'current-password'}" ${creating ? raw('minlength="8"') : ''}>
            </label>
            ${creating ? html`<label class="field"><span>Confirmation</span>
                <input class="input" name="confirm" type="password" required autocomplete="new-password">
            </label>` : html`<label class="check"><input type="checkbox" name="remember" checked> Rester connecté (30 jours)</label>`}
            <div class="error-text" data-error role="alert"></div>
            <button class="btn btn-primary btn-block">${submitLabel}</button>
            ${signupEnabled && !setupRequired ? html`
                <p class="auth-switch">${view === 'signup'
                    ? html`Déjà un compte ? <a href="#" data-switch="login">Se connecter</a>`
                    : html`Pas encore de compte ? <a href="#" data-switch="signup">Créer un compte</a>`}</p>` : ''}
        </form>
    </div>`);

    root.querySelector('[data-switch]')?.addEventListener('click', (e) => {
        e.preventDefault();
        renderAuth(root, {setupRequired, signupEnabled, onDone, mode: e.target.dataset.switch});
    });

    const form = root.querySelector('form');
    form.addEventListener('submit', async (e) => {
        e.preventDefault();
        const error = root.querySelector('[data-error]');
        const button = form.querySelector('button');
        error.textContent = '';
        if (creating && form.password.value !== form.confirm.value) {
            error.textContent = 'Les mots de passe ne correspondent pas';
            return;
        }
        button.disabled = true;
        try {
            if (view === 'setup') {
                await api.setup(form.code.value.trim(), form.username.value.trim(), form.password.value);
            } else if (view === 'signup') {
                await api.register(form.username.value.trim(), form.password.value);
            } else {
                await api.login(form.username.value.trim(), form.password.value, form.remember.checked);
            }
            onDone();
        } catch (err) {
            error.textContent = err.message;
            button.disabled = false;
        }
    });
}
