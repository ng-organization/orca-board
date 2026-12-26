import { createHash } from "node:crypto";
import { z } from "zod";

/** 没给配置时用的规则：仓库根 .gitleaks.toml 去掉注释的全文，由 default-rules.e2e.test.ts 核对一字不差。写在代码里是因为装到别处、打包以后没有仓库根可读。 */
export const DEFAULT_GITLEAKS_CONFIG_TOML = String.raw`rules = [
  { id = "adafruit-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:adafruit)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9_-]{32})(?:[^A-Za-z0-9]|$)''', description = "Identified a potential Adafruit API Key, which could lead to unauthorized access to Adafruit services and sensitive data exposure.", keywords = ["adafruit"] },
  { id = "adobe-client-id-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:adobe)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Detected a pattern that resembles an Adobe OAuth Web Client ID, posing a risk of compromised Adobe integrations and data breaches.", entropy = 2, keywords = ["adobe"] },
  { id = "adobe-client-secret-adjacent", regex = '''(?:\b|_)(p8e-(?i)[a-z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Discovered a potential Adobe Client Secret, which, if exposed, could allow unauthorized Adobe service access and data manipulation.", entropy = 2, keywords = ["p8e-"] },
  { id = "airtable-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:airtable)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{17})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a possible Airtable API Key, potentially compromising database access and leading to data leakage or alteration.", keywords = ["airtable"] },
  { id = "algolia-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:algolia)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Identified an Algolia API Key, which could result in unauthorized search operations and data exposure on Algolia-managed platforms.", keywords = ["algolia"] },
  { id = "alibaba-access-key-id-adjacent", regex = '''(?:\b|_)(LTAI(?i)[a-z0-9]{20})(?:[^A-Za-z0-9]|$)''', description = "Detected an Alibaba Cloud AccessKey ID, posing a risk of unauthorized cloud resource access and potential data compromise.", entropy = 2, keywords = ["ltai"] },
  { id = "alibaba-secret-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:alibaba)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{30})(?:[^A-Za-z0-9]|$)''', description = "Discovered a potential Alibaba Cloud Secret Key, potentially allowing unauthorized operations and data access within Alibaba Cloud.", entropy = 2, keywords = ["alibaba"] },
  { id = "anthropic-admin-api-key-adjacent", regex = '''(?:\b|_)(sk-ant-admin01-[a-zA-Z0-9_\-]{93}AA)(?:[^A-Za-z0-9]|$)''', description = "Detected an Anthropic Admin API Key, risking unauthorized access to administrative functions and sensitive AI model configurations.", keywords = ["sk-ant-admin01"] },
  { id = "anthropic-api-key-adjacent", regex = '''(?:\b|_)(sk-ant-api03-[a-zA-Z0-9_\-]{93}AA)(?:[^A-Za-z0-9]|$)''', description = "Identified an Anthropic API Key, which may compromise AI assistant integrations and expose sensitive data to unauthorized access.", keywords = ["sk-ant-api03"] },
  { id = "asana-client-id-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:asana)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9]{16})(?:[^A-Za-z0-9]|$)''', description = "Discovered a potential Asana Client ID, risking unauthorized access to Asana projects and sensitive task information.", keywords = ["asana"] },
  { id = "asana-client-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:asana)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Identified an Asana Client Secret, which could lead to compromised project management integrity and unauthorized access.", keywords = ["asana"] },
  { id = "atlassian-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:(?-i:ATLASSIAN|[Aa]tlassian)|(?-i:CONFLUENCE|[Cc]onfluence)|(?-i:JIRA|[Jj]ira))(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{20}[a-f0-9]{4})(?:[^A-Za-z0-9]|$)|(?:\b|_)(ATATT3[A-Za-z0-9_\-=]{186})(?:[^A-Za-z0-9]|$)''', description = "Detected an Atlassian API token, posing a threat to project management and collaboration tool security and data confidentiality.", entropy = 3.5, keywords = [ "atlassian", "confluence", "jira", "atatt3", ] },
  { id = "authress-service-client-access-key-adjacent", regex = '''(?:\b|_)((?:sc|ext|scauth|authress)_(?i)[a-z0-9]{5,30}\.[a-z0-9]{4,6}\.(?-i:acc)[_-][a-z0-9-]{10,32}\.[a-z0-9+/_=-]{30,120})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a possible Authress Service Client Access Key, which may compromise access control services and sensitive data.", entropy = 2, keywords = [ "sc_", "ext_", "scauth_", "authress_", ] },
  { id = "aws-amazon-bedrock-api-key-long-lived-adjacent", regex = '''(?:\b|_)(ABSK[A-Za-z0-9+/]{109,269}={0,2})(?:[^A-Za-z0-9]|$)''', description = "Identified a pattern that may indicate long-lived Amazon Bedrock API keys, risking unauthorized Amazon Bedrock usage", entropy = 3, keywords = ["absk"] },
  { id = "azure-ad-client-secret-adjacent", regex = '''(?:^|[^A-Za-z0-9])([a-zA-Z0-9_~.]{3}\dQ~[a-zA-Z0-9_~.-]{31,34})(?:[^A-Za-z0-9]|$)''', description = "Azure AD Client Secret", entropy = 3, keywords = ["q~"] },
  { id = "beamer-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:beamer)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(b_[a-z0-9=_\-]{44})(?:[^A-Za-z0-9]|$)''', description = "Detected a Beamer API token, potentially compromising content management and exposing sensitive notifications and updates.", keywords = ["beamer"] },
  { id = "bitbucket-client-id-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:bitbucket)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Discovered a potential Bitbucket Client ID, risking unauthorized repository access and potential codebase exposure.", keywords = ["bitbucket"] },
  { id = "bitbucket-client-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:bitbucket)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{64})(?:[^A-Za-z0-9]|$)''', description = "Discovered a potential Bitbucket Client Secret, posing a risk of compromised code repositories and unauthorized access.", keywords = ["bitbucket"] },
  { id = "bittrex-access-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:bittrex)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Identified a Bittrex Access Key, which could lead to unauthorized access to cryptocurrency trading accounts and financial loss.", keywords = ["bittrex"] },
  { id = "bittrex-secret-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:bittrex)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Detected a Bittrex Secret Key, potentially compromising cryptocurrency transactions and financial security.", keywords = ["bittrex"] },
  { id = "cisco-meraki-api-key-adjacent", regex = '''[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:(?-i:[Mm]eraki|MERAKI))(?:[ \t\w.-]{0,20})[\s'"]{0,3})(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{40})(?:[^A-Za-z0-9]|$)''', description = "Cisco Meraki is a cloud-managed IT solution that provides networking, security, and device management through an easy-to-use interface.", entropy = 3, keywords = ["meraki"] },
  { id = "cloudflare-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:cloudflare)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9_-]{40})(?:[^A-Za-z0-9]|$)''', description = "Detected a Cloudflare API Key, potentially compromising cloud application deployments and operational security.", entropy = 2, keywords = ["cloudflare"] },
  { id = "cloudflare-global-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:cloudflare)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{37})(?:[^A-Za-z0-9]|$)''', description = "Detected a Cloudflare Global API Key, potentially compromising cloud application deployments and operational security.", entropy = 2, keywords = ["cloudflare"] },
  { id = "cloudflare-origin-ca-key-adjacent", regex = '''(?:\b|_)(v1\.0-[a-f0-9]{24}-[a-f0-9]{146})(?:[^A-Za-z0-9]|$)''', description = "Detected a Cloudflare Origin CA Key, potentially compromising cloud application deployments and operational security.", entropy = 2, keywords = [ "cloudflare", "v1.0-", ] },
  { id = "codecov-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:codecov)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Found a pattern resembling a Codecov Access Token, posing a risk of unauthorized access to code coverage reports and sensitive data.", keywords = ["codecov"] },
  { id = "cohere-api-token-adjacent", regex = '''[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:cohere|CO_API_KEY)(?:[ \t\w.-]{0,20})[\s'"]{0,3})(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-zA-Z0-9]{40})(?:[^A-Za-z0-9]|$)''', description = "Identified a Cohere Token, posing a risk of unauthorized access to AI services and data manipulation.", entropy = 4, keywords = [ "cohere", "co_api_key", ] },
  { id = "coinbase-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:coinbase)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9_-]{64})(?:[^A-Za-z0-9]|$)''', description = "Detected a Coinbase Access Token, posing a risk of unauthorized access to cryptocurrency accounts and financial transactions.", keywords = ["coinbase"] },
  { id = "confluent-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:confluent)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{16})(?:[^A-Za-z0-9]|$)''', description = "Identified a Confluent Access Token, which could compromise access to streaming data platforms and sensitive data flow.", keywords = ["confluent"] },
  { id = "confluent-secret-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:confluent)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Found a Confluent Secret Key, potentially risking unauthorized operations and data access within Confluent services.", keywords = ["confluent"] },
  { id = "contentful-delivery-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:contentful)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{43})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Contentful delivery API token, posing a risk to content management systems and data integrity.", keywords = ["contentful"] },
  { id = "curl-auth-header-adjacent", regex = '''(?:\b|_)curl\b(?:.*?|.*?(?:[\r\n]{1,2}.*?){1,5})[ \t\n\r](?:-H|--header)(?:=|[ \t]{0,5})(?:"(?i)(?:Authorization:[ \t]{0,5}(?:Basic[ \t]([a-z0-9+/]{8,}={0,3})|(?:Bearer|(?:Api-)?Token)[ \t]([\w=~@.+/-]{8,})|([\w=~@.+/-]{8,}))|(?:(?:X-(?:[a-z]+-)?)?(?:Api-?)?(?:Key|Token)):[ \t]{0,5}([\w=~@.+/-]{8,}))"|'(?i)(?:Authorization:[ \t]{0,5}(?:Basic[ \t]([a-z0-9+/]{8,}={0,3})|(?:Bearer|(?:Api-)?Token)[ \t]([\w=~@.+/-]{8,})|([\w=~@.+/-]{8,}))|(?:(?:X-(?:[a-z]+-)?)?(?:Api-?)?(?:Key|Token)):[ \t]{0,5}([\w=~@.+/-]{8,}))')(?:[^A-Za-z0-9]|$)''', description = "Discovered a potential authorization token provided in a curl command header, which could compromise the curl accessed resource.", entropy = 2.75, keywords = ["curl"] },
  { id = "curl-auth-user-adjacent", regex = '''(?:\b|_)curl\b(?:.*|.*(?:[\r\n]{1,2}.*){1,5})[ \t\n\r](?:-u|--user)(?:=|[ \t]{0,5})("(:[^"]{3,}|[^:"]{3,}:|[^:"]{3,}:[^"]{3,})"|'([^:']{3,}:[^']{3,})'|((?:"[^"]{3,}"|'[^']{3,}'|[\w$@.-]+):(?:"[^"]{3,}"|'[^']{3,}'|[\w$@{}.-]+)))(?:[^A-Za-z0-9]|$)''', description = "Discovered a potential basic authorization token provided in a curl command, which could compromise the curl accessed resource.", entropy = 2, keywords = ["curl"], allowlists = [{ regexes = [ '''[^:]+:(?:change(?:it|me)|pass(?:word)?|pwd|test|token|\*+|x+)''', '''['"]?<[^>]+>['"]?:['"]?<[^>]+>|<[^:]+:[^>]+>['"]?''', '''[^:]+:\[[^]]+]''', '''['"]?[^:]+['"]?:['"]?\$(?:\d|\w+|\{(?:\d|\w+)})['"]?''', '''\$\([^)]+\):\$\([^)]+\)''', '''['"]?\$?{{[^}]+}}['"]?:['"]?\$?{{[^}]+}}['"]?''', ] }] },
  { id = "databricks-api-token-adjacent", regex = '''(?:\b|_)(dapi[a-f0-9]{32}(?:-\d)?)(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Databricks API token, which may compromise big data analytics platforms and sensitive data processing.", entropy = 3, keywords = ["dapi"] },
  { id = "datadog-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:datadog)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{40})(?:[^A-Za-z0-9]|$)''', description = "Detected a Datadog Access Token, potentially risking monitoring and analytics data exposure and manipulation.", keywords = ["datadog"] },
  { id = "defined-networking-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:dnkey)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(dnkey-[a-z0-9=_\-]{26}-[a-z0-9=_\-]{52})(?:[^A-Za-z0-9]|$)''', description = "Identified a Defined Networking API token, which could lead to unauthorized network operations and data breaches.", keywords = ["dnkey"] },
  { id = "digitalocean-access-token-adjacent", regex = '''(?:\b|_)(doo_v1_[a-f0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Found a DigitalOcean OAuth Access Token, risking unauthorized cloud resource access and data compromise.", entropy = 3, keywords = ["doo_v1_"] },
  { id = "digitalocean-pat-adjacent", regex = '''(?:\b|_)(dop_v1_[a-f0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Discovered a DigitalOcean Personal Access Token, posing a threat to cloud infrastructure security and data privacy.", entropy = 3, keywords = ["dop_v1_"] },
  { id = "digitalocean-refresh-token-adjacent", regex = '''(?i)(?:\b|_)(dor_v1_[a-f0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a DigitalOcean OAuth Refresh Token, which could allow prolonged unauthorized access and resource manipulation.", keywords = ["dor_v1_"] },
  { id = "discord-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:discord)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Detected a Discord API key, potentially compromising communication channels and user data privacy on Discord.", keywords = ["discord"] },
  { id = "discord-client-id-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:discord)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9]{18})(?:[^A-Za-z0-9]|$)''', description = "Identified a Discord client ID, which may lead to unauthorized integrations and data exposure in Discord applications.", entropy = 2, keywords = ["discord"] },
  { id = "discord-client-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:discord)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{32})(?:[^A-Za-z0-9]|$)''', description = "Discovered a potential Discord client secret, risking compromised Discord bot integrations and data leaks.", entropy = 2, keywords = ["discord"] },
  { id = "droneci-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:droneci)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Detected a Droneci Access Token, potentially compromising continuous integration and deployment workflows.", keywords = ["droneci"] },
  { id = "dropbox-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:dropbox)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{15})(?:[^A-Za-z0-9]|$)''', description = "Identified a Dropbox API secret, which could lead to unauthorized file access and data breaches in Dropbox storage.", keywords = ["dropbox"] },
  { id = "dropbox-long-lived-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:dropbox)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{11}(AAAAAAAAAA)[a-z0-9\-_=]{43})(?:[^A-Za-z0-9]|$)''', description = "Found a Dropbox long-lived API token, risking prolonged unauthorized access to cloud storage and sensitive data.", keywords = ["dropbox"] },
  { id = "dropbox-short-lived-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:dropbox)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(sl\.[a-z0-9\-=_]{135})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Dropbox short-lived API token, posing a risk of temporary but potentially harmful data access and manipulation.", keywords = ["dropbox"] },
  { id = "etsy-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:(?-i:ETSY|[Ee]tsy))(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{24})(?:[^A-Za-z0-9]|$)''', description = "Found an Etsy Access Token, potentially compromising Etsy shop management and customer data.", entropy = 3, keywords = ["etsy"] },
  { id = "facebook-access-token-adjacent", regex = '''(?i)(?:\b|_)(\d{15,16}(\||%)[0-9a-z\-_]{27,40})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Facebook Access Token, posing a risk of unauthorized access to Facebook accounts and personal data exposure.", entropy = 3, keywords = ["facebook"] },
  { id = "facebook-page-access-token-adjacent", regex = '''(?:\b|_)(EAA[MC](?i)[a-z0-9]{100,})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Facebook Page Access Token, posing a risk of unauthorized access to Facebook accounts and personal data exposure.", entropy = 4, keywords = [ "eaam", "eaac", ] },
  { id = "facebook-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:facebook)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Facebook Application secret, posing a risk of unauthorized access to Facebook accounts and personal data exposure.", entropy = 3, keywords = ["facebook"] },
  { id = "fastly-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:fastly)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{32})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Fastly API key, which may compromise CDN and edge cloud services, leading to content delivery and security issues.", keywords = ["fastly"] },
  { id = "finicity-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:finicity)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Detected a Finicity API token, potentially risking financial data access and unauthorized financial operations.", keywords = ["finicity"] },
  { id = "finicity-client-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:finicity)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{20})(?:[^A-Za-z0-9]|$)''', description = "Identified a Finicity Client Secret, which could lead to compromised financial service integrations and data breaches.", keywords = ["finicity"] },
  { id = "finnhub-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:finnhub)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{20})(?:[^A-Za-z0-9]|$)''', description = "Found a Finnhub Access Token, risking unauthorized access to financial market data and analytics.", keywords = ["finnhub"] },
  { id = "flickr-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:flickr)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Flickr Access Token, posing a risk of unauthorized photo management and potential data leakage.", keywords = ["flickr"] },
  { id = "flyio-access-token-adjacent", regex = '''(?:\b|_)((?:fo1_[\w-]{43}|fm1[ar]_[a-zA-Z0-9+\/]{100,}={0,3}|fm2_[a-zA-Z0-9+\/]{100,}={0,3}))(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Fly.io API key", entropy = 4, keywords = [ "fo1_", "fm1", "fm2_", ] },
  { id = "freshbooks-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:freshbooks)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Freshbooks Access Token, posing a risk to accounting software access and sensitive financial data exposure.", keywords = ["freshbooks"] },
  { id = "gcp-api-key-adjacent", regex = '''(?:\b|_)(AIza[\w-]{35})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a GCP API key, which could lead to unauthorized access to Google Cloud services and data breaches.", entropy = 4, keywords = ["aiza"], allowlists = [{ regexes = [ '''(?:AIza)Syabcdefghijklmnopqrstuvwxyz1234567''', '''(?:AIza)SyAnLA7NfeLquW1tJFpx_eQCxoX-oo6YyIs''', '''(?:AIza)SyCkEhVjf3pduRDt6d1yKOMitrUEke8agEM''', '''(?:AIza)SyDMAScliyLx7F0NPDEJi1QmyCgHIAODrlU''', '''(?:AIza)SyD3asb-2pEZVqMkmL6M9N6nHZRR_znhrh0''', '''(?:AIza)yDNSXIbFmlXbIE6mCzDLQAqITYefhixbX4A''', '''(?:AIza)SyAdOS2zB6NCsk1pCdZ4-P6GBdi_UUPwX7c''', '''(?:AIza)SyASWm6HmTMdYWpgMnjRBjxcQ9CKctWmLd4''', '''(?:AIza)SyANUvH9H9BsUccjsu2pCmEkOPjjaXeDQgY''', '''(?:AIza)SyA5_iVawFQ8ABuTZNUdcwERLJv_a_p4wtM''', '''(?:AIza)SyA4UrcGxgwQFTfaI3no3t7Lt1sjmdnP5sQ''', '''(?:AIza)SyDSb51JiIcB6OJpwwMicseKRhhrOq1cS7g''', '''(?:AIza)SyBF2RrAIm4a0mO64EShQfqfd2AFnzAvvuU''', '''(?:AIza)SyBcE-OOIbhjyR83gm4r2MFCu4MJmprNXsw''', '''(?:AIza)SyB8qGxt4ec15vitgn44duC5ucxaOi4FmqE''', '''(?:AIza)SyA8vmApnrHNFE0bApF4hoZ11srVL_n0nvY''', ] }] },
  { id = "gitter-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:gitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9_-]{40})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Gitter Access Token, which may lead to unauthorized access to chat and communication services.", keywords = ["gitter"] },
  { id = "gocardless-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:gocardless)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(live_(?i)[a-z0-9\-_=]{40})(?:[^A-Za-z0-9]|$)''', description = "Detected a GoCardless API token, potentially risking unauthorized direct debit payment operations and financial data exposure.", keywords = [ "live_", "gocardless", ] },
  { id = "grafana-api-key-adjacent", regex = '''(?i)(?:\b|_)(eyJrIjoi[A-Za-z0-9]{70,400}={0,3})(?:[^A-Za-z0-9]|$)''', description = "Identified a Grafana API key, which could compromise monitoring dashboards and sensitive data analytics.", entropy = 3, keywords = ["eyjrijoi"] },
  { id = "grafana-cloud-api-token-adjacent", regex = '''(?i)(?:\b|_)(glc_[A-Za-z0-9+/]{32,400}={0,3})(?:[^A-Za-z0-9]|$)''', description = "Found a Grafana cloud API token, risking unauthorized access to cloud-based monitoring services and data exposure.", entropy = 3, keywords = ["glc_"] },
  { id = "grafana-service-account-token-adjacent", regex = '''(?i)(?:\b|_)(glsa_[A-Za-z0-9]{32}_[A-Fa-f0-9]{8})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Grafana service account token, posing a risk of compromised monitoring services and data integrity.", entropy = 3, keywords = ["glsa_"] },
  { id = "hashicorp-tf-password-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:administrator_login_password|password)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}("[a-z0-9=_\-]{8,20}")(?:[^A-Za-z0-9]|$)''', description = "Identified a HashiCorp Terraform password field, risking unauthorized infrastructure configuration and security breaches.", path = '''(?i)\.(?:tf|hcl)$''', entropy = 2, keywords = [ "administrator_login_password", "password", ] },
  { id = "heroku-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:heroku)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''', description = "Detected a Heroku API Key, potentially compromising cloud application deployments and operational security.", keywords = ["heroku"] },
  { id = "heroku-api-key-v2-adjacent", regex = '''(?:\b|_)((HRKU-AA[0-9a-zA-Z_-]{58}))(?:[^A-Za-z0-9]|$)''', description = "Detected a Heroku API Key, potentially compromising cloud application deployments and operational security.", entropy = 4, keywords = ["hrku-aa"] },
  { id = "hubspot-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:hubspot)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12})(?:[^A-Za-z0-9]|$)''', description = "Found a HubSpot API Token, posing a risk to CRM data integrity and unauthorized marketing operations.", keywords = ["hubspot"] },
  { id = "huggingface-access-token-adjacent", regex = '''(?:\b|_)(hf_(?i:[a-z]{34}))(?:[^A-Za-z0-9]|$)''', description = "Discovered a Hugging Face Access token, which could lead to unauthorized access to AI models and sensitive data.", entropy = 2, keywords = ["hf_"] },
  { id = "huggingface-organization-api-token-adjacent", regex = '''(?:\b|_)(api_org_(?i:[a-z]{34}))(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Hugging Face Organization API token, potentially compromising AI organization accounts and associated data.", entropy = 2, keywords = ["api_org_"] },
  { id = "infracost-api-token-adjacent", regex = '''(?:\b|_)(ico-[a-zA-Z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Detected an Infracost API Token, risking unauthorized access to cloud cost estimation tools and financial data.", entropy = 3, keywords = ["ico-"] },
  { id = "intercom-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:intercom)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{60})(?:[^A-Za-z0-9]|$)''', description = "Identified an Intercom API Token, which could compromise customer communication channels and data privacy.", keywords = ["intercom"] },
  { id = "intra42-client-secret-adjacent", regex = '''(?:\b|_)(s-s4t2(?:ud|af)-(?i)[abcdef0123456789]{64})(?:[^A-Za-z0-9]|$)''', description = "Found a Intra42 client secret, which could lead to unauthorized access to the 42School API and sensitive data.", entropy = 3, keywords = [ "intra", "s-s4t2ud-", "s-s4t2af-", ] },
  { id = "jfrog-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:jfrog|artifactory|bintray|xray)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{73})(?:[^A-Za-z0-9]|$)''', description = "Found a JFrog API Key, posing a risk of unauthorized access to software artifact repositories and build pipelines.", keywords = [ "jfrog", "artifactory", "bintray", "xray", ] },
  { id = "jfrog-identity-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:jfrog|artifactory|bintray|xray)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Discovered a JFrog Identity Token, potentially compromising access to JFrog services and sensitive software artifacts.", keywords = [ "jfrog", "artifactory", "bintray", "xray", ] },
  { id = "jwt-adjacent", regex = '''(?:\b|_)(ey[a-zA-Z0-9]{17,}\.ey[a-zA-Z0-9\/\\_-]{17,}\.(?:[a-zA-Z0-9\/\\_-]{10,}={0,2})?)(?:[^A-Za-z0-9]|$)''', description = "Uncovered a JSON Web Token, which may lead to unauthorized access to web applications and sensitive user data.", entropy = 3, keywords = ["ey"] },
  { id = "jwt-base64-adjacent", regex = '''(?:\b|_)ZXlK(?:(?P<alg>aGJHY2lPaU)|(?P<apu>aGNIVWlPaU)|(?P<apv>aGNIWWlPaU)|(?P<aud>aGRXUWlPaU)|(?P<b64>aU5qUWlP)|(?P<crit>amNtbDBJanBi)|(?P<cty>amRIa2lPaU)|(?P<epk>bGNHc2lPbn)|(?P<enc>bGJtTWlPaU)|(?P<jku>cWEzVWlPaU)|(?P<jwk>cWQyc2lPb)|(?P<iss>cGMzTWlPaU)|(?P<iv>cGRpSTZJ)|(?P<kid>cmFXUWlP)|(?P<k_ops>clpYbGZiM0J6SWpwY)|(?P<kty>cmRIa2lPaUp)|(?P<nonce>dWIyNWpaU0k2)|(?P<p2c>d01tTWlP)|(?P<p2s>d01uTWlPaU)|(?P<ppt>d2NIUWlPaU)|(?P<sub>emRXSWlPaU)|(?P<svt>emRuUWlP)|(?P<tag>MFlXY2lPaU)|(?P<typ>MGVYQWlPaUp)|(?P<url>MWNtd2l)|(?P<use>MWMyVWlPaUp)|(?P<ver>MlpYSWlPaU)|(?P<version>MlpYSnphVzl1SWpv)|(?P<x>NElqb2)|(?P<x5c>NE5XTWlP)|(?P<x5t>NE5YUWlPaU)|(?P<x5ts256>NE5YUWpVekkxTmlJNkl)|(?P<x5u>NE5YVWlPaU)|(?P<zip>NmFYQWlPaU))[a-zA-Z0-9\/\\_+\-\r\n]{40,}={0,2}''', description = "Detected a Base64-encoded JSON Web Token, posing a risk of exposing encoded authentication and data exchange information.", entropy = 2, keywords = ["zxlk"] },
  { id = "kraken-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:kraken)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9\/=_\+\-]{80,90})(?:[^A-Za-z0-9]|$)''', description = "Identified a Kraken Access Token, potentially compromising cryptocurrency trading accounts and financial security.", keywords = ["kraken"] },
  { id = "kucoin-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:kucoin)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{24})(?:[^A-Za-z0-9]|$)''', description = "Found a Kucoin Access Token, risking unauthorized access to cryptocurrency exchange services and transactions.", keywords = ["kucoin"] },
  { id = "kucoin-secret-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:kucoin)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Kucoin Secret Key, which could lead to compromised cryptocurrency operations and financial data breaches.", keywords = ["kucoin"] },
  { id = "launchdarkly-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:launchdarkly)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{40})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Launchdarkly Access Token, potentially compromising feature flag management and application functionality.", keywords = ["launchdarkly"] },
  { id = "linear-client-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:linear)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Identified a Linear Client Secret, which may compromise secure integrations and sensitive project management data.", entropy = 2, keywords = ["linear"] },
  { id = "linkedin-client-id-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:linked[_-]?in)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{14})(?:[^A-Za-z0-9]|$)''', description = "Found a LinkedIn Client ID, risking unauthorized access to LinkedIn integrations and professional data exposure.", entropy = 2, keywords = [ "linkedin", "linked_in", "linked-in", ] },
  { id = "linkedin-client-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:linked[_-]?in)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{16})(?:[^A-Za-z0-9]|$)''', description = "Discovered a LinkedIn Client secret, potentially compromising LinkedIn application integrations and user data.", entropy = 2, keywords = [ "linkedin", "linked_in", "linked-in", ] },
  { id = "lob-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:lob)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}((live|test)_[a-f0-9]{35})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Lob API Key, which could lead to unauthorized access to mailing and address verification services.", keywords = [ "test_", "live_", ] },
  { id = "lob-pub-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:lob)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}((test|live)_pub_[a-f0-9]{31})(?:[^A-Za-z0-9]|$)''', description = "Detected a Lob Publishable API Key, posing a risk of exposing mail and print service integrations.", keywords = [ "test_pub", "live_pub", "_pub", ] },
  { id = "looker-client-id-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:looker)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{20})(?:[^A-Za-z0-9]|$)''', description = "Found a Looker Client ID, risking unauthorized access to a Looker account and exposing sensitive data.", keywords = ["looker"] },
  { id = "looker-client-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:looker)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{24})(?:[^A-Za-z0-9]|$)''', description = "Found a Looker Client Secret, risking unauthorized access to a Looker account and exposing sensitive data.", keywords = ["looker"] },
  { id = "mailchimp-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:MailchimpSDK.initialize|mailchimp)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{32}-us\d\d)(?:[^A-Za-z0-9]|$)''', description = "Identified a Mailchimp API key, potentially compromising email marketing campaigns and subscriber data.", keywords = ["mailchimp"] },
  { id = "mailgun-private-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:mailgun)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(key-[a-f0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Found a Mailgun private API token, risking unauthorized email service operations and data breaches.", keywords = ["mailgun"] },
  { id = "mailgun-pub-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:mailgun)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(pubkey-[a-f0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Mailgun public validation key, which could expose email verification processes and associated data.", keywords = ["mailgun"] },
  { id = "mailgun-signing-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:mailgun)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-h0-9]{32}-[a-h0-9]{8}-[a-h0-9]{8})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Mailgun webhook signing key, potentially compromising email automation and data integrity.", keywords = ["mailgun"] },
  { id = "mapbox-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:mapbox)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(pk\.[a-z0-9]{60}\.[a-z0-9]{22})(?:[^A-Za-z0-9]|$)''', description = "Detected a MapBox API token, posing a risk to geospatial services and sensitive location data exposure.", keywords = ["mapbox"] },
  { id = "mattermost-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:mattermost)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{26})(?:[^A-Za-z0-9]|$)''', description = "Identified a Mattermost Access Token, which may compromise team communication channels and data privacy.", keywords = ["mattermost"] },
  { id = "maxmind-license-key-adjacent", regex = '''(?:\b|_)([A-Za-z0-9]{6}_[A-Za-z0-9]{29}_mmk)(?:[^A-Za-z0-9]|$)''', description = "Discovered a potential MaxMind license key.", entropy = 4, keywords = ["_mmk"] },
  { id = "messagebird-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:message[_-]?bird)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{25})(?:[^A-Za-z0-9]|$)''', description = "Found a MessageBird API token, risking unauthorized access to communication platforms and message data.", keywords = [ "messagebird", "message-bird", "message_bird", ] },
  { id = "messagebird-client-id-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:message[_-]?bird)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''', description = "Discovered a MessageBird client ID, potentially compromising API integrations and sensitive communication data.", keywords = [ "messagebird", "message-bird", "message_bird", ] },
  { id = "netlify-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:netlify)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{40,46})(?:[^A-Za-z0-9]|$)''', description = "Detected a Netlify Access Token, potentially compromising web hosting services and site management.", keywords = ["netlify"] },
  { id = "new-relic-browser-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:new-relic|newrelic|new_relic)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(NRJS-[a-f0-9]{19})(?:[^A-Za-z0-9]|$)''', description = "Identified a New Relic ingest browser API token, risking unauthorized access to application performance data and analytics.", keywords = ["nrjs-"] },
  { id = "new-relic-insert-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:new-relic|newrelic|new_relic)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(NRII-[a-z0-9-]{32})(?:[^A-Za-z0-9]|$)''', description = "Discovered a New Relic insight insert key, compromising data injection into the platform.", keywords = ["nrii-"] },
  { id = "new-relic-user-api-id-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:new-relic|newrelic|new_relic)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Found a New Relic user API ID, posing a risk to application monitoring services and data integrity.", keywords = [ "new-relic", "newrelic", "new_relic", ] },
  { id = "new-relic-user-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:new-relic|newrelic|new_relic)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(NRAK-[a-z0-9]{27})(?:[^A-Za-z0-9]|$)''', description = "Discovered a New Relic user API Key, which could lead to compromised application insights and performance monitoring.", keywords = ["nrak"] },
  { id = "notion-api-token-adjacent", regex = '''(?:\b|_)(ntn_[0-9]{11}[A-Za-z0-9]{32}[A-Za-z0-9]{3})(?:[^A-Za-z0-9]|$)''', description = "Notion API token", entropy = 4, keywords = ["ntn_"] },
  { id = "npm-access-token-adjacent", regex = '''(?i)(?:\b|_)(npm_[a-z0-9]{36})(?:[^A-Za-z0-9]|$)''', description = "Uncovered an npm access token, potentially compromising package management and code repository access.", entropy = 2, keywords = ["npm_"] },
  { id = "nytimes-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:nytimes|new-york-times,|newyorktimes)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9=_\-]{32})(?:[^A-Za-z0-9]|$)''', description = "Detected a Nytimes Access Token, risking unauthorized access to New York Times APIs and content services.", keywords = [ "nytimes", "new-york-times", "newyorktimes", ] },
  { id = "octopus-deploy-api-key-adjacent", regex = '''(?:\b|_)(API-[A-Z0-9]{26})(?:[^A-Za-z0-9]|$)''', description = "Discovered a potential Octopus Deploy API key, risking application deployments and operational security.", entropy = 3, keywords = ["api-"] },
  { id = "okta-access-token-adjacent", regex = '''[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:(?-i:[Oo]kta|OKTA))(?:[ \t\w.-]{0,20})[\s'"]{0,3})(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(00[\w=\-]{40})(?:[^A-Za-z0-9]|$)''', description = "Identified an Okta Access Token, which may compromise identity management services and user authentication data.", entropy = 4, keywords = ["okta"] },
  { id = "openai-api-key-adjacent", regex = '''(?:\b|_)(sk-(?:proj|svcacct|admin)-(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})T3BlbkFJ(?:[A-Za-z0-9_-]{74}|[A-Za-z0-9_-]{58})|sk-[a-zA-Z0-9]{20}T3BlbkFJ[a-zA-Z0-9]{20})(?:[^A-Za-z0-9]|$)''', description = "Found an OpenAI API Key, posing a risk of unauthorized access to AI services and data manipulation.", entropy = 3, keywords = ["t3blbkfj"] },
  { id = "openshift-user-token-adjacent", regex = '''(?:\b|_)(sha256~[\w-]{43})(?:[^A-Za-z0-9]|$)''', description = "Found an OpenShift user token, potentially compromising an OpenShift/Kubernetes cluster.", entropy = 3.5, keywords = ["sha256~"] },
  { id = "plaid-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:plaid)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(access-(?:sandbox|development|production)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Plaid API Token, potentially compromising financial data aggregation and banking services.", keywords = ["plaid"] },
  { id = "plaid-client-id-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:plaid)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{24})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Plaid Client ID, which could lead to unauthorized financial service integrations and data breaches.", entropy = 3.5, keywords = ["plaid"] },
  { id = "plaid-secret-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:plaid)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{30})(?:[^A-Za-z0-9]|$)''', description = "Detected a Plaid Secret key, risking unauthorized access to financial accounts and sensitive transaction data.", entropy = 3.5, keywords = ["plaid"] },
  { id = "planetscale-api-token-adjacent", regex = '''(?:\b|_)(pscale_tkn_(?i)[\w=\.-]{32,64})(?:[^A-Za-z0-9]|$)''', description = "Identified a PlanetScale API token, potentially compromising database management and operations.", entropy = 3, keywords = ["pscale_tkn_"] },
  { id = "planetscale-oauth-token-adjacent", regex = '''(?:\b|_)(pscale_oauth_[\w=\.-]{32,64})(?:[^A-Za-z0-9]|$)''', description = "Found a PlanetScale OAuth token, posing a risk to database access control and sensitive data integrity.", entropy = 3, keywords = ["pscale_oauth_"] },
  { id = "planetscale-password-adjacent", regex = '''(?i)(?:\b|_)(pscale_pw_(?i)[\w=\.-]{32,64})(?:[^A-Za-z0-9]|$)''', description = "Discovered a PlanetScale password, which could lead to unauthorized database operations and data breaches.", entropy = 3, keywords = ["pscale_pw_"] },
  { id = "postman-api-token-adjacent", regex = '''(?:\b|_)(PMAK-(?i)[a-f0-9]{24}\-[a-f0-9]{34})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Postman API token, potentially compromising API testing and development workflows.", entropy = 3, keywords = ["pmak-"] },
  { id = "prefect-api-token-adjacent", regex = '''(?:\b|_)(pnu_[a-zA-Z0-9]{36})(?:[^A-Za-z0-9]|$)''', description = "Detected a Prefect API token, risking unauthorized access to workflow management and automation services.", entropy = 2, keywords = ["pnu_"] },
  { id = "privateai-api-token-adjacent", regex = '''[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:private[_-]?ai)(?:[ \t\w.-]{0,20})[\s'"]{0,3})(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{32})(?:[^A-Za-z0-9]|$)''', description = "Identified a PrivateAI Token, posing a risk of unauthorized access to AI services and data manipulation.", entropy = 3, keywords = [ "privateai", "private_ai", "private-ai", ] },
  { id = "pulumi-api-token-adjacent", regex = '''(?:\b|_)(pul-[a-f0-9]{40})(?:[^A-Za-z0-9]|$)''', description = "Found a Pulumi API token, posing a risk to infrastructure as code services and cloud resource management.", entropy = 2, keywords = ["pul-"] },
  { id = "rapidapi-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:rapidapi)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9_-]{50})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a RapidAPI Access Token, which could lead to unauthorized access to various APIs and data services.", keywords = ["rapidapi"] },
  { id = "readme-api-token-adjacent", regex = '''(?:\b|_)(rdme_[a-z0-9]{70})(?:[^A-Za-z0-9]|$)''', description = "Detected a Readme API token, risking unauthorized documentation management and content exposure.", entropy = 2, keywords = ["rdme_"] },
  { id = "rubygems-api-token-adjacent", regex = '''(?:\b|_)(rubygems_[a-f0-9]{48})(?:[^A-Za-z0-9]|$)''', description = "Identified a Rubygem API token, potentially compromising Ruby library distribution and package management.", entropy = 2, keywords = ["rubygems_"] },
  { id = "scalingo-api-token-adjacent", regex = '''(?:\b|_)(tk-us-[\w-]{48})(?:[^A-Za-z0-9]|$)''', description = "Found a Scalingo API token, posing a risk to cloud platform services and application deployment security.", entropy = 2, keywords = ["tk-us-"] },
  { id = "sendbird-access-id-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:sendbird)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Sendbird Access ID, which could compromise chat and messaging platform integrations.", keywords = ["sendbird"] },
  { id = "sendbird-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:sendbird)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{40})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Sendbird Access Token, potentially risking unauthorized access to communication services and user data.", keywords = ["sendbird"] },
  { id = "sendgrid-api-token-adjacent", regex = '''(?:\b|_)(SG\.(?i)[a-z0-9=_\-\.]{66})(?:[^A-Za-z0-9]|$)''', description = "Detected a SendGrid API token, posing a risk of unauthorized email service operations and data exposure.", entropy = 2, keywords = ["sg."] },
  { id = "sendinblue-api-token-adjacent", regex = '''(?:\b|_)(xkeysib-[a-f0-9]{64}\-(?i)[a-z0-9]{16})(?:[^A-Za-z0-9]|$)''', description = "Identified a Sendinblue API token, which may compromise email marketing services and subscriber data privacy.", entropy = 2, keywords = ["xkeysib-"] },
  { id = "sentry-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:sentry)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Found a Sentry.io Access Token (old format), risking unauthorized access to error tracking services and sensitive application data.", entropy = 3, keywords = ["sentry"] },
  { id = "sentry-org-token-adjacent", regex = '''(?:\b|_)sntrys_eyJpYXQiO[a-zA-Z0-9+/]{10,200}(?:LCJyZWdpb25fdXJs|InJlZ2lvbl91cmwi|cmVnaW9uX3VybCI6)[a-zA-Z0-9+/]{10,200}={0,2}_[a-zA-Z0-9+/]{43}(?:[^A-Za-z0-9]|$)''', description = "Found a Sentry.io Organization Token, risking unauthorized access to error tracking services and sensitive application data.", entropy = 4.5, keywords = ["sntrys_eyjpyxqio"] },
  { id = "sentry-user-token-adjacent", regex = '''(?:\b|_)(sntryu_[a-f0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Found a Sentry.io User Token, risking unauthorized access to error tracking services and sensitive application data.", entropy = 3.5, keywords = ["sntryu_"] },
  { id = "settlemint-application-access-token-adjacent", regex = '''(?:\b|_)(sm_aat_[a-zA-Z0-9]{16})(?:[^A-Za-z0-9]|$)''', description = "Found a Settlemint Application Access Token.", entropy = 3, keywords = ["sm_aat"] },
  { id = "settlemint-personal-access-token-adjacent", regex = '''(?:\b|_)(sm_pat_[a-zA-Z0-9]{16})(?:[^A-Za-z0-9]|$)''', description = "Found a Settlemint Personal Access Token.", entropy = 3, keywords = ["sm_pat"] },
  { id = "settlemint-service-access-token-adjacent", regex = '''(?:\b|_)(sm_sat_[a-zA-Z0-9]{16})(?:[^A-Za-z0-9]|$)''', description = "Found a Settlemint Service Access Token.", entropy = 3, keywords = ["sm_sat"] },
  { id = "shippo-api-token-adjacent", regex = '''(?:\b|_)(shippo_(?:live|test)_[a-fA-F0-9]{40})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Shippo API token, potentially compromising shipping services and customer order data.", entropy = 2, keywords = ["shippo_"] },
  { id = "sidekiq-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:BUNDLE_ENTERPRISE__CONTRIBSYS__COM|BUNDLE_GEMS__CONTRIBSYS__COM)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-f0-9]{8}:[a-f0-9]{8})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Sidekiq Secret, which could lead to compromised background job processing and application data breaches.", keywords = [ "bundle_enterprise__contribsys__com", "bundle_gems__contribsys__com", ] },
  { id = "sidekiq-sensitive-url-adjacent", regex = '''(?i)(?:\b|_)https?://([a-f0-9]{8}:[a-f0-9]{8})@(?:gems.contribsys.com|enterprise.contribsys.com)(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Sidekiq Sensitive URL, potentially exposing internal job queues and sensitive operation details.", keywords = [ "gems.contribsys.com", "enterprise.contribsys.com", ] },
  { id = "snyk-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:snyk[_.-]?(?:(?:api|oauth)[_.-]?)?(?:key|token))(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Snyk API token, potentially compromising software vulnerability scanning and code security.", keywords = ["snyk"] },
  { id = "sonar-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:sonar[_.-]?(login|token))(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}((?:squ_|sqp_|sqa_)?[a-z0-9=_\-]{40})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Sonar API token, potentially compromising software vulnerability scanning and code security.", secretGroup = 2, keywords = ["sonar"] },
  { id = "sourcegraph-access-token-adjacent", regex = '''(?i)(?:\b|_)((sgp_(?:[a-fA-F0-9]{16}|local)_[a-fA-F0-9]{40}|sgp_[a-fA-F0-9]{40}|[a-fA-F0-9]{40}))(?:[^A-Za-z0-9]|$)''', description = "Sourcegraph is a code search and navigation engine.", entropy = 3, keywords = [ "sgp_", "sourcegraph", ] },
  { id = "square-access-token-adjacent", regex = '''(?:\b|_)((?:EAAA|sq0atp-)[\w-]{22,60})(?:[^A-Za-z0-9]|$)''', description = "Detected a Square Access Token, risking unauthorized payment processing and financial transaction exposure.", entropy = 2, keywords = [ "sq0atp-", "eaaa", ] },
  { id = "squarespace-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:squarespace)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[^A-Za-z0-9]|$)''', description = "Identified a Squarespace Access Token, which may compromise website management and content control on Squarespace.", keywords = ["squarespace"] },
  { id = "stripe-access-token-adjacent", regex = '''(?:\b|_)((?:sk|rk)_(?:test|live|prod)_[a-zA-Z0-9]{10,99})(?:[^A-Za-z0-9]|$)''', description = "Found a Stripe Access Token, posing a risk to payment processing services and sensitive financial data.", entropy = 2, keywords = [ "sk_test", "sk_live", "sk_prod", "rk_test", "rk_live", "rk_prod", ] },
  { id = "sumologic-access-id-adjacent", regex = '''[\w.-]{0,50}?(?i:[\w.-]{0,50}?(?:(?-i:[Ss]umo|SUMO))(?:[ \t\w.-]{0,20})[\s'"]{0,3})(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(su[a-zA-Z0-9]{12})(?:[^A-Za-z0-9]|$)''', description = "Discovered a SumoLogic Access ID, potentially compromising log management services and data analytics integrity.", entropy = 3, keywords = ["sumo"] },
  { id = "sumologic-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:(?-i:[Ss]umo|SUMO))(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{64})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a SumoLogic Access Token, which could lead to unauthorized access to log data and analytics insights.", entropy = 3, keywords = ["sumo"] },
  { id = "telegram-bot-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:telegr)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9]{5,16}:(?-i:A)[a-z0-9_\-]{34})(?:[^A-Za-z0-9]|$)''', description = "Detected a Telegram Bot API Token, risking unauthorized bot operations and message interception on Telegram.", keywords = ["telegr"] },
  { id = "travisci-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:travis)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{22})(?:[^A-Za-z0-9]|$)''', description = "Identified a Travis CI Access Token, potentially compromising continuous integration services and codebase security.", keywords = ["travis"] },
  { id = "twitch-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:twitch)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{30})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Twitch API token, which could compromise streaming services and account integrations.", keywords = ["twitch"] },
  { id = "twitter-access-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:twitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{45})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Twitter Access Secret, potentially risking unauthorized Twitter integrations and data breaches.", keywords = ["twitter"] },
  { id = "twitter-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:twitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([0-9]{15,25}-[a-zA-Z0-9]{20,40})(?:[^A-Za-z0-9]|$)''', description = "Detected a Twitter Access Token, posing a risk of unauthorized account operations and social media data exposure.", keywords = ["twitter"] },
  { id = "twitter-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:twitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{25})(?:[^A-Za-z0-9]|$)''', description = "Identified a Twitter API Key, which may compromise Twitter application integrations and user data security.", keywords = ["twitter"] },
  { id = "twitter-api-secret-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:twitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{50})(?:[^A-Za-z0-9]|$)''', description = "Found a Twitter API Secret, risking the security of Twitter app integrations and sensitive data access.", keywords = ["twitter"] },
  { id = "twitter-bearer-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:twitter)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(A{22}[a-zA-Z0-9%]{80,100})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Twitter Bearer Token, potentially compromising API access and data retrieval from Twitter.", keywords = ["twitter"] },
  { id = "typeform-api-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:typeform)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(tfp_[a-z0-9\-_\.=]{59})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Typeform API token, which could lead to unauthorized survey management and data collection.", keywords = ["tfp_"] },
  { id = "vault-batch-token-adjacent", regex = '''(?:\b|_)(hvb\.[\w-]{138,300})(?:[^A-Za-z0-9]|$)''', description = "Detected a Vault Batch Token, risking unauthorized access to secret management services and sensitive data.", entropy = 4, keywords = ["hvb."] },
  { id = "vault-service-token-adjacent", regex = '''(?:\b|_)((?:hvs\.[\w-]{90,120}|s\.(?i:[a-z0-9]{24})))(?:[^A-Za-z0-9]|$)''', description = "Identified a Vault Service Token, potentially compromising infrastructure security and access to sensitive credentials.", entropy = 3.5, keywords = [ "hvs.", "s.", ], allowlists = [{ regexes = [ '''s\.[A-Za-z]{24}''', ] }] },
  { id = "yandex-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:yandex)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(t1\.[A-Z0-9a-z_-]+[=]{0,2}\.[A-Z0-9a-z_-]{86}[=]{0,2})(?:[^A-Za-z0-9]|$)''', description = "Found a Yandex Access Token, posing a risk to Yandex service integrations and user data privacy.", keywords = ["yandex"] },
  { id = "yandex-api-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:yandex)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(AQVN[A-Za-z0-9_\-]{35,38})(?:[^A-Za-z0-9]|$)''', description = "Discovered a Yandex API Key, which could lead to unauthorized access to Yandex services and data manipulation.", keywords = ["yandex"] },
  { id = "yandex-aws-access-token-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:yandex)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}(YC[a-zA-Z0-9_\-]{38})(?:[^A-Za-z0-9]|$)''', description = "Uncovered a Yandex AWS Access Token, potentially compromising cloud resource access and data security on Yandex Cloud.", keywords = ["yandex"] },
  { id = "zendesk-secret-key-adjacent", regex = '''(?i)[\w.-]{0,50}?(?:zendesk)(?:[ \t\w.-]{0,20})[\s'"]{0,3}(?:=|>|:{1,3}=|\|\||:|=>|\?=|,)[\x60'"\s=]{0,5}([a-z0-9]{40})(?:[^A-Za-z0-9]|$)''', description = "Detected a Zendesk Secret Key, risking unauthorized access to customer support services and sensitive ticketing data.", keywords = ["zendesk"] },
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

const ADJACENT_SUFFIX = "-adjacent";
const ADJACENT_RULE_IDS: ReadonlySet<string> = new Set(
  [...DEFAULT_GITLEAKS_CONFIG_TOML.matchAll(/^ {2}\{ id = "([^"]+)"/gmu)].map((match) => match[1] ?? ""),
);

/** 上面放宽的规则报成自带的原名：同一个密钥两条都认得出时，后面的去重才会并成一处。别的规则名不碰。 */
function toBundledRuleId(ruleId: string): string {
  return ADJACENT_RULE_IDS.has(ruleId) ? ruleId.slice(0, -ADJACENT_SUFFIX.length) : ruleId;
}

const GitleaksFindingSchema = z.object({
  RuleID: z.string().min(1).transform(toBundledRuleId),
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

export type KillChildGroupOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly scope: "child" | "group";
      readonly reason: string;
      readonly error: unknown;
    };

export interface KillChildGroupDeps {
  readonly signal?: (target: number, sig: NodeJS.Signals) => void;
  readonly platform?: NodeJS.Platform;
}

function formatKillError(err: unknown): string {
  const code = getErrorCode(err);
  const message = formatUnknownError(err);
  return code !== undefined && !message.includes(code) ? `${code}: ${message}` : message;
}

function trySignalProcessGroup(
  pid: number | undefined,
  platform: NodeJS.Platform,
  signal: (target: number, sig: NodeJS.Signals) => void,
): { readonly done: true } | { readonly done: false; readonly groupError: unknown } {
  if (pid === undefined || pid <= 0 || platform === "win32") return { done: false, groupError: null };
  try {
    signal(-pid, "SIGKILL");
    return { done: true };
  } catch (err: unknown) {
    if (getErrorCode(err) === "ESRCH") return { done: true };
    return { done: false, groupError: err };
  }
}

function tryKillChildProcess(
  pid: number | undefined,
  platform: NodeJS.Platform,
  signal: (target: number, sig: NodeJS.Signals) => void,
  fallbackKill: () => unknown,
): { readonly done: true } | { readonly done: false; readonly error: unknown } {
  try {
    if (platform !== "win32" && pid !== undefined && pid > 0) {
      signal(pid, "SIGKILL");
      return { done: true };
    }
    if (fallbackKill() === false) {
      return { done: false, error: new Error("child kill returned false") };
    }
    return { done: true };
  } catch (err: unknown) {
    if (getErrorCode(err) === "ESRCH") return { done: true };
    return { done: false, error: err };
  }
}

function buildChildKillFailure(groupError: unknown, childError: unknown): KillChildGroupOutcome {
  const groupCode = groupError === null ? undefined : getErrorCode(groupError);
  const childCode = getErrorCode(childError);
  const detail =
    groupError !== null && groupCode !== childCode
      ? `group: ${formatKillError(groupError)}; child: ${formatKillError(childError)}`
      : formatKillError(childError);
  return {
    ok: false,
    scope: "child",
    reason: `failed to kill child process (${detail})`,
    error: childError,
  };
}

/**
 * Kills a detached child process group (and its descendants).
 * - `ESRCH` means the group has already exited.
 * - `EPERM` on macOS can mean either a recently exited zombie group or a real permission error;
 *   fall back to killing the child directly via `signal(pid, "SIGKILL")` on non-Windows so
 *   `EPERM` throws synchronously instead of emitting an `error` event on the child.
 * - Other errors also fall back to killing the child directly, and are still reported as failures.
 */
export function killChildProcessGroup(
  pid: number | undefined,
  fallbackKill: () => unknown,
  deps: KillChildGroupDeps = {},
): KillChildGroupOutcome {
  const signal = deps.signal ?? process.kill.bind(process);
  const platform = deps.platform ?? process.platform;
  const groupResult = trySignalProcessGroup(pid, platform, signal);
  if (groupResult.done) return { ok: true };
  const { groupError } = groupResult;
  const childResult = tryKillChildProcess(pid, platform, signal, fallbackKill);
  if (!childResult.done) {
    return buildChildKillFailure(groupError, childResult.error);
  }
  if (groupError !== null && getErrorCode(groupError) !== "EPERM") {
    return {
      ok: false,
      scope: "group",
      reason: `failed to kill process group (${formatKillError(groupError)}); fell back to child kill`,
      error: groupError,
    };
  }
  return { ok: true };
}
