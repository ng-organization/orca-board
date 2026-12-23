import { createHash } from "node:crypto";
import { z } from "zod";

/** 没给配置时用的规则：仓库根 .gitleaks.toml 去掉注释的全文，由 default-rules.e2e.test.ts 核对一字不差。写在代码里是因为装到别处、打包以后没有仓库根可读。 */
export const DEFAULT_GITLEAKS_CONFIG_TOML = String.raw`rules = [
  { id = "adafruit-api-key", regex = '''(?i)[\w.-]{0,50}?(?:adafruit)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9_-]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "adobe-client-id", regex = '''(?i)[\w.-]{0,50}?(?:adobe)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "adobe-client-secret", regex = '''(?:\b|_)(p8e-(?i)[a-z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "airtable-api-key", regex = '''(?i)[\w.-]{0,50}?(?:airtable)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{17})(?:[^A-Za-z0-9]|$)''' },
  { id = "algolia-api-key", regex = '''(?i)[\w.-]{0,50}?(?:algolia)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "alibaba-access-key-id", regex = '''(?:\b|_)(LTAI(?i)[a-z0-9]{20})(?:[^A-Za-z0-9]|$)''' },
  { id = "alibaba-secret-key", regex = '''(?i)[\w.-]{0,50}?(?:alibaba)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{30})(?:[^A-Za-z0-9]|$)''' },
  { id = "anthropic-admin-api-key", regex = '''(?:\b|_)(sk-ant-admin01-[a-zA-Z0-9_\-]{93}AA)(?:[^A-Za-z0-9]|$)''' },
  { id = "anthropic-api-key", regex = '''(?:\b|_)(sk-ant-api03-[a-zA-Z0-9_\-]{93}AA)(?:[^A-Za-z0-9]|$)''' },
  { id = "asana-client-id", regex = '''(?i)[\w.-]{0,50}?(?:asana)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9]{16})(?:[^A-Za-z0-9]|$)''' },
  { id = "asana-client-secret", regex = '''(?i)[\w.-]{0,50}?(?:asana)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "atlassian-api-token", regex = '''(?i)[\w.-]{0,50}?(?:(?-i:ATLASSIAN|[Aa]tlassian)|(?-i:CONFLUENCE|[Cc]onfluence)|(?-i:JIRA|[Jj]ira))(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{20}[a-f0-9]{4})(?:[^A-Za-z0-9]|$)|(?:\b|_)(ATATT3[A-Za-z0-9_\-=]{186})(?:[^A-Za-z0-9]|$)''' },
  { id = "authress-service-client-access-key", regex = '''(?:\b|_)((?:sc|ext|scauth|authress)_(?i)[a-z0-9]{5,30}\.[a-z0-9]{4,6}\.(?-i:acc)[_-][a-z0-9-]{10,32}\.[a-z0-9+/_=-]{30,120})(?:[^A-Za-z0-9]|$)''' },
  { id = "aws-amazon-bedrock-api-key-long-lived", regex = '''(?:\b|_)(ABSK[A-Za-z0-9+/]{109,269}={0,2})(?:[^A-Za-z0-9]|$)''' },
  { id = "azure-ad-client-secret", regex = '''(?:^|[^A-Za-z0-9])([a-zA-Z0-9_~.]{3}\dQ~[a-zA-Z0-9_~.-]{31,34})(?:[^A-Za-z0-9]|$)''' },
  { id = "beamer-api-token", regex = '''(?i)[\w.-]{0,50}?(?:beamer)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(b_[a-z0-9=_\-]{44})(?:[^A-Za-z0-9]|$)''' },
  { id = "bitbucket-client-id", regex = '''(?i)[\w.-]{0,50}?(?:bitbucket)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "bitbucket-client-secret", regex = '''(?i)[\w.-]{0,50}?(?:bitbucket)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "bittrex-access-key", regex = '''(?i)[\w.-]{0,50}?(?:bittrex)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "bittrex-secret-key", regex = '''(?i)[\w.-]{0,50}?(?:bittrex)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "cisco-meraki-api-key", regex = '''[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:(?-i:[Mm]eraki|MERAKI))(?:[ \t\w.-]{0,20})[\s'"]{0,3})(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "cloudflare-api-key", regex = '''(?i)[\w.-]{0,50}?(?:cloudflare)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9_-]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "cloudflare-global-api-key", regex = '''(?i)[\w.-]{0,50}?(?:cloudflare)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{37})(?:[^A-Za-z0-9]|$)''' },
  { id = "cloudflare-origin-ca-key", regex = '''(?:\b|_)(v1\.0-[a-f0-9]{24}-[a-f0-9]{146})(?:[^A-Za-z0-9]|$)''' },
  { id = "codecov-access-token", regex = '''(?i)[\w.-]{0,50}?(?:codecov)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "cohere-api-token", regex = '''[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:cohere|CO_API_KEY)(?:[ \t\w.-]{0,20})[\s'"]{0,3})(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-zA-Z0-9]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "coinbase-access-token", regex = '''(?i)[\w.-]{0,50}?(?:coinbase)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9_-]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "confluent-access-token", regex = '''(?i)[\w.-]{0,50}?(?:confluent)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{16})(?:[^A-Za-z0-9]|$)''' },
  { id = "confluent-secret-key", regex = '''(?i)[\w.-]{0,50}?(?:confluent)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "contentful-delivery-api-token", regex = '''(?i)[\w.-]{0,50}?(?:contentful)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{43})(?:[^A-Za-z0-9]|$)''' },
  { id = "databricks-api-token", regex = '''(?:\b|_)(dapi[a-f0-9]{32}(?:-\d)?)(?:[^A-Za-z0-9]|$)''' },
  { id = "datadog-access-token", regex = '''(?i)[\w.-]{0,50}?(?:datadog)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "defined-networking-api-token", regex = '''(?i)[\w.-]{0,50}?(?:dnkey)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(dnkey-[a-z0-9=_\-]{26}-[a-z0-9=_\-]{52})(?:[^A-Za-z0-9]|$)''' },
  { id = "digitalocean-access-token", regex = '''(?:\b|_)(doo_v1_[a-f0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "digitalocean-pat", regex = '''(?:\b|_)(dop_v1_[a-f0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "digitalocean-refresh-token", regex = '''(?i)(?:\b|_)(dor_v1_[a-f0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "discord-api-token", regex = '''(?i)[\w.-]{0,50}?(?:discord)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "discord-client-id", regex = '''(?i)[\w.-]{0,50}?(?:discord)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9]{18})(?:[^A-Za-z0-9]|$)''' },
  { id = "discord-client-secret", regex = '''(?i)[\w.-]{0,50}?(?:discord)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "droneci-access-token", regex = '''(?i)[\w.-]{0,50}?(?:droneci)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "dropbox-api-token", regex = '''(?i)[\w.-]{0,50}?(?:dropbox)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{15})(?:[^A-Za-z0-9]|$)''' },
  { id = "dropbox-long-lived-api-token", regex = '''(?i)[\w.-]{0,50}?(?:dropbox)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{11}(AAAAAAAAAA)[a-z0-9\-_=]{43})(?:[^A-Za-z0-9]|$)''' },
  { id = "dropbox-short-lived-api-token", regex = '''(?i)[\w.-]{0,50}?(?:dropbox)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(sl\.[a-z0-9\-=_]{135})(?:[^A-Za-z0-9]|$)''' },
  { id = "etsy-access-token", regex = '''(?i)[\w.-]{0,50}?(?:(?-i:ETSY|[Ee]tsy))(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{24})(?:[^A-Za-z0-9]|$)''' },
  { id = "facebook-access-token", regex = '''(?i)(?:\b|_)(\d{15,16}(\||%)[0-9a-z\-_]{27,40})(?:[^A-Za-z0-9]|$)''' },
  { id = "facebook-page-access-token", regex = '''(?:\b|_)(EAA[MC](?i)[a-z0-9]{100,})(?:[^A-Za-z0-9]|$)''' },
  { id = "facebook-secret", regex = '''(?i)[\w.-]{0,50}?(?:facebook)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "fastly-api-token", regex = '''(?i)[\w.-]{0,50}?(?:fastly)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "finicity-api-token", regex = '''(?i)[\w.-]{0,50}?(?:finicity)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "finicity-client-secret", regex = '''(?i)[\w.-]{0,50}?(?:finicity)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{20})(?:[^A-Za-z0-9]|$)''' },
  { id = "finnhub-access-token", regex = '''(?i)[\w.-]{0,50}?(?:finnhub)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{20})(?:[^A-Za-z0-9]|$)''' },
  { id = "flickr-access-token", regex = '''(?i)[\w.-]{0,50}?(?:flickr)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "flyio-access-token", regex = '''(?:\b|_)((?:fo1_[\w-]{43}|fm1[ar]_[a-zA-Z0-9+\/]{100,}={0,3}|fm2_[a-zA-Z0-9+\/]{100,}={0,3}))(?:[^A-Za-z0-9]|$)''' },
  { id = "freshbooks-access-token", regex = '''(?i)[\w.-]{0,50}?(?:freshbooks)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "gcp-api-key", regex = '''(?:\b|_)(AIza[\w-]{35})(?:[^A-Za-z0-9]|$)''' },
  { id = "gitter-access-token", regex = '''(?i)[\w.-]{0,50}?(?:gitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9_-]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "gocardless-api-token", regex = '''(?i)[\w.-]{0,50}?(?:gocardless)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(live_(?i)[a-z0-9\-_=]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "grafana-api-key", regex = '''(?i)(?:\b|_)(eyJrIjoi[A-Za-z0-9]{70,400}={0,3})(?:[^A-Za-z0-9]|$)''' },
  { id = "grafana-cloud-api-token", regex = '''(?i)(?:\b|_)(glc_[A-Za-z0-9+/]{32,400}={0,3})(?:[^A-Za-z0-9]|$)''' },
  { id = "grafana-service-account-token", regex = '''(?i)(?:\b|_)(glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8})(?:[^A-Za-z0-9]|$)''' },
  { id = "hashicorp-tf-password", regex = '''(?i)[\w.-]{0,50}?(?:administrator_login_password|password)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}("[a-z0-9=_\-]{8,20}")(?:[^A-Za-z0-9]|$)''' },
  { id = "heroku-api-key", regex = '''(?i)[\w.-]{0,50}?(?:heroku)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''' },
  { id = "heroku-api-key-v2", regex = '''(?:\b|_)((HRKU-AA[0-9a-zA-Z_-]{58}))(?:[^A-Za-z0-9]|$)''' },
  { id = "hubspot-api-key", regex = '''(?i)[\w.-]{0,50}?(?:hubspot)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})(?:[^A-Za-z0-9]|$)''' },
  { id = "huggingface-access-token", regex = '''(?:\b|_)(hf_(?i:[a-z]{34}))(?:[^A-Za-z0-9]|$)''' },
  { id = "huggingface-organization-api-token", regex = '''(?:\b|_)(api_org_(?i:[a-z]{34}))(?:[^A-Za-z0-9]|$)''' },
  { id = "infracost-api-token", regex = '''(?:\b|_)(ico-[a-zA-Z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "intercom-api-key", regex = '''(?i)[\w.-]{0,50}?(?:intercom)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{60})(?:[^A-Za-z0-9]|$)''' },
  { id = "intra42-client-secret", regex = '''(?:\b|_)(s-s4t2(?:ud|af)-(?i)[abcdef0123456789]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "jfrog-api-key", regex = '''(?i)[\w.-]{0,50}?(?:jfrog|artifactory|bintray|xray)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{73})(?:[^A-Za-z0-9]|$)''' },
  { id = "jfrog-identity-token", regex = '''(?i)[\w.-]{0,50}?(?:jfrog|artifactory|bintray|xray)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "jwt", regex = '''(?:\b|_)(ey[a-zA-Z0-9]{17,}\.ey[a-zA-Z0-9\/\\_-]{17,}\.(?:[a-zA-Z0-9\/\\_-]{10,}={0,2})?)(?:[^A-Za-z0-9]|$)''' },
  { id = "jwt-base64", regex = '''(?:\b|_)ZXlK(?:(?P<alg>aGJHY2lPaU)|(?P<apu>aGNIVWlPaU)|(?P<apv>aGNIWWlPaU)|(?P<aud>aGRXUWlPaU)|(?P<b64>aU5qUWlP)|(?P<crit>amNtbDBJanBi)|(?P<cty>amRIa2lPaU)|(?P<epk>bGNHc2lPbn)|(?P<enc>bGJtTWlPaU)|(?P<jku>cWEzVWlPaU)|(?P<jwk>cWQyc2lPb)|(?P<iss>cGMzTWlPaU)|(?P<iv>cGRpSTZJ)|(?P<kid>cmFXUWlP)|(?P<k_ops>clpYbGZiM0J6SWpwY)|(?P<kty>cmRIa2lPaUp)|(?P<nonce>dWIyNWpaU0k2)|(?P<p2c>d01tTWlP)|(?P<p2s>d01uTWlPaU)|(?P<ppt>d2NIUWlPaU)|(?P<sub>emRXSWlPaU)|(?P<svt>emRuUWlP)|(?P<tag>MFlXY2lPaU)|(?P<typ>MGVYQWlPaUp)|(?P<url>MWNtd2l)|(?P<use>MWMyVWlPaUp)|(?P<ver>MlpYSWlPaU)|(?P<version>MlpYSnphVzl1SWpv)|(?P<x>NElqb2)|(?P<x5c>NE5XTWlP)|(?P<x5t>NE5YUWlPaU)|(?P<x5ts256>NE5YUWpVekkxTmlJNkl)|(?P<x5u>NE5YVWlPaU)|(?P<zip>NmFYQWlPaU))[a-zA-Z0-9\/\\_+\-\r\n]{40,}={0,2}''' },
  { id = "kraken-access-token", regex = '''(?i)[\w.-]{0,50}?(?:kraken)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9\/=_\+\-]{80,90})(?:[^A-Za-z0-9]|$)''' },
  { id = "kucoin-access-token", regex = '''(?i)[\w.-]{0,50}?(?:kucoin)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{24})(?:[^A-Za-z0-9]|$)''' },
  { id = "kucoin-secret-key", regex = '''(?i)[\w.-]{0,50}?(?:kucoin)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''' },
  { id = "launchdarkly-access-token", regex = '''(?i)[\w.-]{0,50}?(?:launchdarkly)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "linear-client-secret", regex = '''(?i)[\w.-]{0,50}?(?:linear)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "linkedin-client-id", regex = '''(?i)[\w.-]{0,50}?(?:linked[_-]?in)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{14})(?:[^A-Za-z0-9]|$)''' },
  { id = "linkedin-client-secret", regex = '''(?i)[\w.-]{0,50}?(?:linked[_-]?in)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{16})(?:[^A-Za-z0-9]|$)''' },
  { id = "lob-api-key", regex = '''(?i)[\w.-]{0,50}?(?:lob)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}((live|test)_[a-f0-9]{35})(?:[^A-Za-z0-9]|$)''' },
  { id = "lob-pub-api-key", regex = '''(?i)[\w.-]{0,50}?(?:lob)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}((test|live)_pub_[a-f0-9]{31})(?:[^A-Za-z0-9]|$)''' },
  { id = "looker-client-id", regex = '''(?i)[\w.-]{0,50}?(?:looker)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{20})(?:[^A-Za-z0-9]|$)''' },
  { id = "looker-client-secret", regex = '''(?i)[\w.-]{0,50}?(?:looker)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{24})(?:[^A-Za-z0-9]|$)''' },
  { id = "mailchimp-api-key", regex = '''(?i)[\w.-]{0,50}?(?:MailchimpSDK.initialize|mailchimp)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{32}-us\d\d)(?:[^A-Za-z0-9]|$)''' },
  { id = "mailgun-private-api-token", regex = '''(?i)[\w.-]{0,50}?(?:mailgun)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(key-[a-f0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "mailgun-pub-key", regex = '''(?i)[\w.-]{0,50}?(?:mailgun)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(pubkey-[a-f0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "mailgun-signing-key", regex = '''(?i)[\w.-]{0,50}?(?:mailgun)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-h0-9]{32}-[a-h0-9]{8}-[a-h0-9]{8})(?:[^A-Za-z0-9]|$)''' },
  { id = "mapbox-api-token", regex = '''(?i)[\w.-]{0,50}?(?:mapbox)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(pk\.[a-z0-9]{60}\.[a-z0-9]{22})(?:[^A-Za-z0-9]|$)''' },
  { id = "mattermost-access-token", regex = '''(?i)[\w.-]{0,50}?(?:mattermost)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{26})(?:[^A-Za-z0-9]|$)''' },
  { id = "maxmind-license-key", regex = '''(?:\b|_)([A-Za-z0-9]{6}_[A-Za-z0-9]{29}_mmk)(?:[^A-Za-z0-9]|$)''' },
  { id = "messagebird-api-token", regex = '''(?i)[\w.-]{0,50}?(?:message[_-]?bird)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{25})(?:[^A-Za-z0-9]|$)''' },
  { id = "messagebird-client-id", regex = '''(?i)[\w.-]{0,50}?(?:message[_-]?bird)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''' },
  { id = "netlify-access-token", regex = '''(?i)[\w.-]{0,50}?(?:netlify)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{40,46})(?:[^A-Za-z0-9]|$)''' },
  { id = "new-relic-browser-api-token", regex = '''(?i)[\w.-]{0,50}?(?:new-relic|newrelic|new_relic)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(NRJS-[a-f0-9]{19})(?:[^A-Za-z0-9]|$)''' },
  { id = "new-relic-insert-key", regex = '''(?i)[\w.-]{0,50}?(?:new-relic|newrelic|new_relic)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(NRII-[a-z0-9-]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "new-relic-user-api-id", regex = '''(?i)[\w.-]{0,50}?(?:new-relic|newrelic|new_relic)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "new-relic-user-api-key", regex = '''(?i)[\w.-]{0,50}?(?:new-relic|newrelic|new_relic)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(NRAK-[a-z0-9]{27})(?:[^A-Za-z0-9]|$)''' },
  { id = "notion-api-token", regex = '''(?:\b|_)(ntn_[0-9]{11}[A-Za-z0-9]{32}[A-Za-z0-9]{3})(?:[^A-Za-z0-9]|$)''' },
  { id = "npm-access-token", regex = '''(?i)(?:\b|_)(npm_[a-z0-9]{36})(?:[^A-Za-z0-9]|$)''' },
  { id = "nytimes-access-token", regex = '''(?i)[\w.-]{0,50}?(?:nytimes|new-york-times,|newyorktimes)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "octopus-deploy-api-key", regex = '''(?:\b|_)(API-[A-Z0-9]{26})(?:[^A-Za-z0-9]|$)''' },
  { id = "okta-access-token", regex = '''[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:(?-i:[Oo]kta|OKTA))(?:[ \t\w.-]{0,20})[\s'"]{0,3})(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(00[\w=\-]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "openai-api-key", regex = '''(?:\b|_)(sk-(?:proj|svcacct|admin)-(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})T3BlbkFJ(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})|sk-[a-zA-Z0-9]{20}T3BlbkFJ[a-zA-Z0-9]{20})(?:[^A-Za-z0-9]|$)''' },
  { id = "openshift-user-token", regex = '''(?:\b|_)(sha256~[\w-]{43})(?:[^A-Za-z0-9]|$)''' },
  { id = "plaid-api-token", regex = '''(?i)[\w.-]{0,50}?(?:plaid)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(access-(?:sandbox|development|production)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''' },
  { id = "plaid-client-id", regex = '''(?i)[\w.-]{0,50}?(?:plaid)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{24})(?:[^A-Za-z0-9]|$)''' },
  { id = "plaid-secret-key", regex = '''(?i)[\w.-]{0,50}?(?:plaid)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{30})(?:[^A-Za-z0-9]|$)''' },
  { id = "planetscale-api-token", regex = '''(?:\b|_)(pscale_tkn_(?i)[\w=\.-]{32,64})(?:[^A-Za-z0-9]|$)''' },
  { id = "planetscale-oauth-token", regex = '''(?:\b|_)(pscale_oauth_[\w=\.-]{32,64})(?:[^A-Za-z0-9]|$)''' },
  { id = "planetscale-password", regex = '''(?i)(?:\b|_)(pscale_pw_(?i)[\w=\.-]{32,64})(?:[^A-Za-z0-9]|$)''' },
  { id = "postman-api-token", regex = '''(?:\b|_)(PMAK-(?i)[a-f0-9]{24}\-[a-f0-9]{34})(?:[^A-Za-z0-9]|$)''' },
  { id = "prefect-api-token", regex = '''(?:\b|_)(pnu_[a-zA-Z0-9]{36})(?:[^A-Za-z0-9]|$)''' },
  { id = "privateai-api-token", regex = '''[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:private[_-]?ai)(?:[ \t\w.-]{0,20})[\s'"]{0,3})(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''' },
  { id = "pulumi-api-token", regex = '''(?:\b|_)(pul-[a-f0-9]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "rapidapi-access-token", regex = '''(?i)[\w.-]{0,50}?(?:rapidapi)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9_-]{50})(?:[^A-Za-z0-9]|$)''' },
  { id = "readme-api-token", regex = '''(?:\b|_)(rdme_[a-z0-9]{70})(?:[^A-Za-z0-9]|$)''' },
  { id = "rubygems-api-token", regex = '''(?:\b|_)(rubygems_[a-f0-9]{48})(?:[^A-Za-z0-9]|$)''' },
  { id = "scalingo-api-token", regex = '''(?:\b|_)(tk-us-[\w-]{48})(?:[^A-Za-z0-9]|$)''' },
  { id = "sendbird-access-id", regex = '''(?i)[\w.-]{0,50}?(?:sendbird)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''' },
  { id = "sendbird-access-token", regex = '''(?i)[\w.-]{0,50}?(?:sendbird)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "sendgrid-api-token", regex = '''(?:\b|_)(SG\.(?i)[a-z0-9=_\-\.]{66})(?:[^A-Za-z0-9]|$)''' },
  { id = "sendinblue-api-token", regex = '''(?:\b|_)(xkeysib-[a-f0-9]{64}\-(?i)[a-z0-9]{16})(?:[^A-Za-z0-9]|$)''' },
  { id = "sentry-access-token", regex = '''(?i)[\w.-]{0,50}?(?:sentry)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "sentry-org-token", regex = '''(?:\b|_)sntrys_eyJpYXQiO[a-zA-Z0-9+/]{10,200}(?:LCJyZWdpb25fdXJs|InJlZ2lvbl91cmwi|cmVnaW9uX3VybCI6)[a-zA-Z0-9+/]{10,200}={0,2}_[a-zA-Z0-9+/]{43}(?:[^A-Za-z0-9]|$)''' },
  { id = "sentry-user-token", regex = '''(?:\b|_)(sntryu_[a-f0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "settlemint-application-access-token", regex = '''(?:\b|_)(sm_aat_[a-zA-Z0-9]{16})(?:[^A-Za-z0-9]|$)''' },
  { id = "settlemint-personal-access-token", regex = '''(?:\b|_)(sm_pat_[a-zA-Z0-9]{16})(?:[^A-Za-z0-9]|$)''' },
  { id = "settlemint-service-access-token", regex = '''(?:\b|_)(sm_sat_[a-zA-Z0-9]{16})(?:[^A-Za-z0-9]|$)''' },
  { id = "shippo-api-token", regex = '''(?:\b|_)(shippo_(?:live|test)_[a-fA-F0-9]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "sidekiq-secret", regex = '''(?i)[\w.-]{0,50}?(?:BUNDLE_ENTERPRISE__CONTRIBSYS__COM|BUNDLE_GEMS__CONTRIBSYS__COM)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{8}:[a-f0-9]{8})(?:[^A-Za-z0-9]|$)''' },
  { id = "sidekiq-sensitive-url", regex = '''(?i)(?:\b|_)https?://([a-f0-9]{8}:[a-f0-9]{8})@(?:gems.contribsys.com|enterprise.contribsys.com)(?:[^A-Za-z0-9]|$)''' },
  { id = "snyk-api-token", regex = '''(?i)[\w.-]{0,50}?(?:snyk[_.-]?(?:(?:api|oauth)[_.-]?)?(?:key|token))(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''' },
  { id = "sonar-api-token", regex = '''(?i)[\w.-]{0,50}?(?:sonar[_.-]?(login|token))(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}((?:squ_|sqp_|sqa_)?[a-z0-9=_\-]{40})(?:[^A-Za-z0-9]|$)''' },
  { id = "sourcegraph-access-token", regex = '''(?i)(?:\b|_)((sgp_(?:[a-fA-F0-9]{16}|local)_[a-fA-F0-9]{40}|sgp_[a-fA-F0-9]{40}|[a-fA-F0-9]{40}))(?:[^A-Za-z0-9]|$)''' },
  { id = "square-access-token", regex = '''(?:\b|_)((?:EAAA|sq0atp-)[\w-]{22,60})(?:[^A-Za-z0-9]|$)''' },
  { id = "squarespace-access-token", regex = '''(?i)[\w.-]{0,50}?(?:squarespace)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''' },
  { id = "stripe-access-token", regex = '''(?:\b|_)((?:sk|rk)_(?:test|live|prod)_[a-zA-Z0-9]{10,99})(?:[^A-Za-z0-9]|$)''' },
  { id = "sumologic-access-id", regex = '''[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:(?-i:[Ss]umo|SUMO))(?:[ \t\w.-]{0,20})[\s'"]{0,3})(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(su[a-zA-Z0-9]{12})(?:[^A-Za-z0-9]|$)''' },
  { id = "sumologic-access-token", regex = '''(?i)[\w.-]{0,50}?(?:(?-i:[Ss]umo|SUMO))(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{64})(?:[^A-Za-z0-9]|$)''' },
  { id = "telegram-bot-api-token", regex = '''(?i)[\w.-]{0,50}?(?:telegr)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9]{5,16}:(?-i:A)[a-z0-9_\-]{34})(?:[^A-Za-z0-9]|$)''' },
  { id = "travisci-access-token", regex = '''(?i)[\w.-]{0,50}?(?:travis)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{22})(?:[^A-Za-z0-9]|$)''' },
  { id = "twitch-api-token", regex = '''(?i)[\w.-]{0,50}?(?:twitch)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{30})(?:[^A-Za-z0-9]|$)''' },
  { id = "twitter-access-secret", regex = '''(?i)[\w.-]{0,50}?(?:twitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{45})(?:[^A-Za-z0-9]|$)''' },
  { id = "twitter-access-token", regex = '''(?i)[\w.-]{0,50}?(?:twitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9]{15,25}-[a-zA-Z0-9]{20,40})(?:[^A-Za-z0-9]|$)''' },
  { id = "twitter-api-key", regex = '''(?i)[\w.-]{0,50}?(?:twitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{25})(?:[^A-Za-z0-9]|$)''' },
  { id = "twitter-api-secret", regex = '''(?i)[\w.-]{0,50}?(?:twitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{50})(?:[^A-Za-z0-9]|$)''' },
  { id = "twitter-bearer-token", regex = '''(?i)[\w.-]{0,50}?(?:twitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(A{22}[a-zA-Z0-9%]{80,100})(?:[^A-Za-z0-9]|$)''' },
  { id = "typeform-api-token", regex = '''(?i)[\w.-]{0,50}?(?:typeform)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(tfp_[a-z0-9\-_\.=]{59})(?:[^A-Za-z0-9]|$)''' },
  { id = "vault-batch-token", regex = '''(?:\b|_)(hvb\.[\w-]{138,300})(?:[^A-Za-z0-9]|$)''' },
  { id = "vault-service-token", regex = '''(?:\b|_)((?:hvs\.[\w-]{90,120}|s\.(?i:[a-z0-9]{24})))(?:[^A-Za-z0-9]|$)''' },
  { id = "yandex-access-token", regex = '''(?i)[\w.-]{0,50}?(?:yandex)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(t1\.[A-Z0-9a-z_-]+[=]{0,2}\.[A-Z0-9a-z_-]{86}[=]{0,2})(?:[^A-Za-z0-9]|$)''' },
  { id = "yandex-api-key", regex = '''(?i)[\w.-]{0,50}?(?:yandex)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(AQVN[A-Za-z0-9_\-]{35,38})(?:[^A-Za-z0-9]|$)''' },
  { id = "yandex-aws-access-token", regex = '''(?i)[\w.-]{0,50}?(?:yandex)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(YC[a-zA-Z0-9_\-]{38})(?:[^A-Za-z0-9]|$)''' },
  { id = "zendesk-secret-key", regex = '''(?i)[\w.-]{0,50}?(?:zendesk)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{40})(?:[^A-Za-z0-9]|$)''' },
]

[extend]
useDefault = true
`;
export const GITLEAKS_LEAK_EXIT_CODE = 2;
export const DEFAULT_GITLEAKS_TIMEOUT_MS = 20_000;
export const DEFAULT_GIT_GITLEAKS_TIMEOUT_MS = 60_000;
export const DEFAULT_GIT_COMMAND_TIMEOUT_MS = 30_000;

const IGNORABLE_FS_CODES: ReadonlySet<string> = new Set([
  "ENOENT",
  "ENOTDIR",
  "EACCES",
  "EPERM",
  "ELOOP",
  "ENAMETOOLONG",
]);

const GitleaksFindingSchema = z.object({
  RuleID: z.string().min(1),
  Description: z.string().optional(),
  StartLine: z.number().int().nonnegative().optional(),
  File: z.string().optional(),
  Commit: z.string().optional(),
  Match: z.string().optional(),
  Secret: z.string().optional(),
});

export const GitleaksReportSchema = z.array(GitleaksFindingSchema);
export type GitleaksFinding = z.infer<typeof GitleaksFindingSchema>;

export type GitleaksScanOutcome =
  | { readonly kind: "clean" }
  | { readonly kind: "leaks"; readonly findings: readonly GitleaksFinding[] }
  | { readonly kind: "missing_binary" }
  | { readonly kind: "error"; readonly message: string };

const GitShaSchema = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/i);

export const PrePushUpdateSchema = z.object({
  localRef: z.string().min(1),
  localSha: GitShaSchema,
  remoteRef: z.string().min(1),
  remoteSha: GitShaSchema,
});

export type PrePushUpdate = z.infer<typeof PrePushUpdateSchema>;

export interface ScanSourceLine {
  readonly location: string;
  readonly text: string;
  readonly isPath?: boolean;
}

export interface ScanVirtualFile {
  readonly relPath?: string;
  readonly locationPrefix: string;
  readonly safeLocationPrefix?: string;
  readonly lines: readonly ScanSourceLine[];
}

export type LeakCategory = "secret" | "private_word";

export interface LeakFinding {
  readonly category: LeakCategory;
  readonly ruleId: string;
  readonly description?: string;
  readonly location: string;
  readonly isPathMatch: boolean;
}

export type LeakScanResult =
  | { readonly kind: "clean" }
  | { readonly kind: "leaks"; readonly findings: readonly LeakFinding[] }
  | { readonly kind: "missing_binary" }
  | {
      readonly kind: "error";
      readonly category?: LeakCategory;
      readonly message: string;
    };

export function shortContentHash(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 12);
}

export function formatPathToken(relPath: string): string {
  return `path[sha256:${shortContentHash(relPath)}]`;
}

export function formatRefToken(refName: string): string {
  return `ref[sha256:${shortContentHash(refName)}]`;
}

export function compareCodeUnitOrder(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function formatUnknownError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function isZeroSha(sha: string): boolean {
  return /^0+$/.test(sha);
}

export function getErrorCode(err: unknown): string | undefined {
  if (typeof err === "object" && err !== null && "code" in err) {
    return typeof err.code === "string" ? err.code : undefined;
  }
  return undefined;
}

export function isIgnorableFsProbeError(err: unknown): boolean {
  const code = getErrorCode(err);
  return code !== undefined && IGNORABLE_FS_CODES.has(code);
}

export function parsePrePushUpdates(stdinText: string): readonly PrePushUpdate[] {
  const updates: PrePushUpdate[] = [];
  for (const rawLine of stdinText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) continue;
    const parts = line.split(/\s+/);
    if (parts.length !== 4) {
      throw new Error(
        `Invalid pre-push input line (expected 4 columns, got ${String(parts.length)})`,
      );
    }
    updates.push(
      PrePushUpdateSchema.parse({
        localRef: parts[0],
        localSha: parts[1],
        remoteRef: parts[2],
        remoteSha: parts[3],
      }),
    );
  }
  return updates;
}
