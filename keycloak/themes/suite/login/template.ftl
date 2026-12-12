<#--
  The suite's sign-in layout (the canvas "Soft: logowanie"): the suite's mark, the page's title, an optional lead, one
  white card with the page's form, then the row of the suite's applications and a line for whoever is stuck. Every
  page of the base theme renders inside it, so error, expired-page, sign-out and device-code pages look the same.
  No language switch (English only) and no password form (DI1).
-->
<#import "footer.ftl" as loginFooter>
<#macro registrationLayout bodyClass="" displayInfo=false displayMessage=true displayRequiredFields=false>
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="robots" content="noindex, nofollow">
    <title>${title!msg("loginTitle")}</title>
    <link rel="icon" href="${url.resourcesPath}/design/marks/suite.svg" type="image/svg+xml">
    <#list (properties.styles!'')?split(' ') as style>
        <#if style?has_content><link href="${url.resourcesPath}/${style}" rel="stylesheet"></#if>
    </#list>
    <#if scripts??>
        <#list scripts as script>
            <script src="${script}" type="text/javascript"></script>
        </#list>
    </#if>
    <script type="module">
        <#outputformat "JavaScript">
        import { startSessionPolling } from ${(url.resourcesPath + "/js/authChecker.js")?c};
        startSessionPolling(${url.ssoLoginInOtherTabsUrl?c});
        </#outputformat>
    </script>
    <script type="module">
        // A provider link is followed once: a second click while Keycloak redirects would start a second sign-in.
        document.addEventListener("click", (event) => {
            const link = event.target.closest("a[data-once-link]");
            if (!link) return;
            if (link.getAttribute("aria-disabled") === "true") { event.preventDefault(); return; }
            link.setAttribute("role", "link");
            link.setAttribute("aria-disabled", "true");
        });
    </script>
    <#if authenticationSession??>
        <script type="module">
            <#outputformat "JavaScript">
            import { checkAuthSession } from ${(url.resourcesPath + "/js/authChecker.js")?c};
            checkAuthSession(${authenticationSession.authSessionIdHash?c});
            </#outputformat>
        </script>
    </#if>
</head>
<body class="dis-app auth-page ${bodyClass}" data-page-id="login-${pageId}">
<#assign current = (client.clientId)!''>
<#assign current = current?remove_ending("-cli")?remove_ending("-mcp")>
<main class="auth">
    <span class="dis-mark-tile dis-mark-tile--lg auth-tile" aria-hidden="true"><img src="${url.resourcesPath}/design/marks/suite.svg" alt=""></span>
    <h1 class="dis-h1 auth-title" id="kc-page-title"><#nested "header"></h1>
    <#if auth?has_content && auth.showUsername() && !auth.showResetCredentials()>
        <p class="dis-lead auth-lead" id="kc-username">
            <span id="kc-attempted-username">${auth.attemptedUsername}</span>
            <a id="reset-login" href="${url.loginRestartFlowUrl}">${msg("restartLoginTooltip")}</a>
        </p>
    <#else>
        <#assign lead><#nested "lead"></#assign>
        <#if lead?markup_string?trim?has_content><p class="dis-lead auth-lead">${lead}</p></#if>
    </#if>
    <section class="dis-card auth-card" aria-labelledby="kc-page-title">
        <#if displayMessage && message?has_content && (message.type != 'warning' || !isAppInitiatedAction??)>
            <#assign state = {"error": "problem", "warning": "waiting", "success": "ok", "info": "neutral"}[message.type]!"neutral">
            <p class="auth-msg auth-msg--${state}" <#if message.type = 'error'>role="alert"<#else>role="status"</#if>>
                <img class="auth-msg__icon" src="${url.resourcesPath}/design/icons/${state}.svg" alt="">
                <span>${kcSanitize(message.summary)?no_esc}</span>
            </p>
        </#if>

        <#nested "form">

        <#if auth?has_content && auth.showTryAnotherWayLink()>
            <form id="kc-select-try-another-way-form" action="${url.loginAction}" method="post">
                <input type="hidden" name="tryAnotherWay" value="on">
                <button type="submit" class="dis-btn auth-secondary auth-block" id="try-another-way">${msg("doTryAnotherWay")}</button>
            </form>
        </#if>

        <#if switchOrganizationEnabled?? && switchOrganizationEnabled>
            <form id="kc-switch-organization-form" action="${url.loginAction}" method="post">
                <input type="hidden" name="switchOrganization" value="true">
                <button type="submit" class="dis-btn auth-secondary auth-block" id="switch-organization">${msg("doSwitchOrganization")}</button>
            </form>
        </#if>

        <#nested "socialProviders">

        <#if displayInfo>
            <div id="kc-info" class="auth-info"><#nested "info"></div>
        </#if>
    </section>

    <#assign apps = (properties.suiteApps!'')?split(' ')?filter(a -> a?has_content)>
    <#if pageId == "login-username" && apps?has_content>
        <div class="auth-apps" aria-hidden="true">
            <#list apps as app>
                <span class="dis-mark-tile auth-app<#if app == current> auth-app--current</#if>"><img src="${url.resourcesPath}/design/marks/${app}.svg" alt=""></span>
            </#list>
        </div>
        <p class="auth-foot">${msg("suiteNoAccess")}</p>
    <#elseif pageId == "error">
        <p class="auth-foot">${msg("suiteStuck")}</p>
    </#if>
    <@loginFooter.content/>
</main>
</body>
</html>
</#macro>
