<#--
  The first page of the suite's sign-in (organization step of the "suite browser" flow): the work e-mail, which leads to
  the organization's own provider, then the realm's other providers (Google) under "or". No password and no
  registration (DI1). The canvas's GitHub and Atlassian buttons are drawn only for providers the realm has (rule 8).
-->
<#import "template.ftl" as layout>
<@layout.registrationLayout displayMessage=!messagesPerField.existsError('username'); section>
    <#if section = "header">
        ${msg("loginAccountTitle")}
    <#elseif section = "lead">
        <#if client?? && client.name?has_content>
            ${msg("suiteContinueTo")} <strong>${advancedMsg(client.name)}</strong>
        </#if>
    <#elseif section = "form">
        <form id="kc-form-login" class="auth-form" onsubmit="login.disabled = true; return true;" action="${url.loginAction}" method="post">
            <#if !usernameHidden??>
                <div class="dis-field">
                    <label for="username" class="dis-label">${msg("suiteWorkEmail")}</label>
                    <input id="username" name="username" class="dis-input auth-input" value="${(login.username!'')}" type="text" inputmode="email"
                           autocomplete="email" autofocus dir="ltr" spellcheck="false" aria-describedby="username-hint<#if messagesPerField.existsError('username')> input-error-username</#if>"
                           <#if messagesPerField.existsError('username')>aria-invalid="true"</#if>>
                    <span id="username-hint" class="dis-hint">${msg("suiteWorkEmailHint")}</span>
                    <#if messagesPerField.existsError('username')>
                        <span id="input-error-username" class="auth-field-error" aria-live="polite">${kcSanitize(messagesPerField.get('username'))?no_esc}</span>
                    </#if>
                </div>
            </#if>
            <button class="dis-btn dis-btn--primary auth-block" name="login" id="kc-login" type="submit">
                ${msg("doLogIn")}
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 12h14M13 6l6 6-6 6"/></svg>
            </button>
        </form>
    <#elseif section = "socialProviders">
        <#if social?? && social.providers?has_content>
            <div class="auth-or"><span>${msg("identity-provider-login-label")}</span></div>
            <ul id="kc-social-providers" class="auth-providers">
                <#list social.providers as p>
                    <li><a data-once-link id="social-${p.alias}" class="dis-btn auth-secondary auth-block" href="${p.loginUrl}">${p.displayName!p.alias}</a></li>
                </#list>
            </ul>
        </#if>
        <p class="auth-note">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="5" y="11" width="14" height="9" rx="2"/><path d="M8 11V8a4 4 0 0 1 8 0v3"/></svg>
            <span>${msg("suiteNote")}</span>
        </p>
    </#if>
</@layout.registrationLayout>
