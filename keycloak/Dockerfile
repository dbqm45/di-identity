# The suite's Keycloak (redesign step 8, docs/plan-motyw-logowania.md): the official image with the suite's sign-in
# theme. Built from the repository root: docker build -f keycloak/Dockerfile . The release publishes it as
# ghcr.io/<owner>/di-identity-keycloak with the same tags as the service; dbqm45/di-deploy runs it. Bump the Keycloak
# version here and in CI together (.github/workflows/ci.yml builds this file for the tests on a real Keycloak).
FROM keycloak/keycloak:26.7
# The theme's templates, words and stylesheet; then the pinned copy of the suite's look (tokens, dis-* classes, marks,
# state icons, Inter), the same files the Admin Console serves, so the look is kept in one place.
COPY keycloak/themes/suite /opt/keycloak/themes/suite
COPY src/admin/design /opt/keycloak/themes/suite/login/resources/design
