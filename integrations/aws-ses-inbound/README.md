# Amazon SES inbound integration

[template.yaml](template.yaml) creates a private, encrypted S3 bucket for raw MIME, a receipt rule, an SNS topic with an HTTPS subscription, and a least-privilege policy for OpenAgentInbox. Deploy the stack in the same AWS Region as your verified SES domain. [SES receiving prerequisites](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-setting-up.html)

## Deploy the stack

1. Choose a CloudFormation stack name. With existing AWS credentials, create an SES provider in OpenAgentInbox with the AWS Region and inbound topic ARN `arn:aws:sns:<region>:<account-id>:<stack-name>-inbound` in the standard AWS partition. Copy the provider's public URL ending in `/webhooks/providers/<providerId>`.
2. Deploy the template with `CreateWebhookSubscription=true` if the provider credentials already allow `sns:ConfirmSubscription` on the topic. To create credentials from the stack outputs, set `CreateWebhookSubscription=false` and use `https://inbox.example.com/webhooks/providers/pending-setup` as the temporary URL.
3. If the Region already has an active rule set, set `CreateReceiptRuleSet=false` and enter that set's name as `ReceiptRuleSetName`. Use an unused `ReceiptRuleName` in the set. Check existing rules for a stop action that would prevent SES from reaching the new rule. [SES receipt rule sets](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-concepts.html)

### Launch in the AWS console

Save [the template from GitHub](https://raw.githubusercontent.com/Nyrest/OpenAgentInbox/master/integrations/aws-ses-inbound/template.yaml) as `template.yaml`. Open [CloudFormation](https://console.aws.amazon.com/cloudformation/home), select the SES receiving Region, and choose **Create stack → With new resources (standard) → Upload a template file**. Upload the saved file, enter the parameters from the steps above, and acknowledge that the template creates IAM resources. [Create a stack from the CloudFormation console](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-console-create-stack.html)

For a quick-create link, first upload the template to an S3 location that CloudFormation can read. Replace the template URL below with the URL-encoded S3 URL and use your chosen Region and stack name. [CloudFormation quick-create links](https://docs.aws.amazon.com/AWSCloudFormation/latest/UserGuide/cfn-console-create-stacks-quick-create-links.html)

```text
https://us-east-1.console.aws.amazon.com/cloudformation/home?region=us-east-1#/stacks/create/review?templateURL=URL_ENCODED_S3_TEMPLATE_URL&stackName=openagentinbox-ses-inbound
```

### Deploy with AWS CLI

Run these commands with a verified recipient domain and the connection's webhook URL. Add `CreateWebhookSubscription=false` to `--parameter-overrides` if you will configure credentials from the stack outputs.

```sh
curl -fL -o template.yaml https://raw.githubusercontent.com/Nyrest/OpenAgentInbox/master/integrations/aws-ses-inbound/template.yaml &&
aws cloudformation deploy \
  --region us-east-1 \
  --stack-name openagentinbox-ses-inbound \
  --template-file template.yaml \
  --capabilities CAPABILITY_IAM \
  --parameter-overrides DomainName=mail.example.com \
    OpenAgentInboxWebhookUrl=https://inbox.example.com/webhooks/providers/PROVIDER_ID
```

## Configure OpenAgentInbox

| CloudFormation output | Where it goes |
| --- | --- |
| `BucketName` | SES inbound S3 bucket field |
| `ObjectPrefix` | SES inbound S3 object prefix field |
| `TopicArn` | SES inbound SNS topic ARN field |
| `ReadPolicyArn` | Attach to the IAM principal for the connection's AWS credentials |

Set the provider's AWS Region to the stack Region. Organization-created providers require explicit AWS credentials. If you set `CreateIamUser=true`, create an access key for the user identified by `ReaderUserName` and configure it on the provider. Otherwise attach `ReadPolicyArn` to the IAM principal for the credentials you supply. [AWS access key management](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html)

The policy can read raw MIME only under the configured bucket prefix and confirm subscriptions to the inbound SNS topic. The app's optional bucket probe uses `HeadBucket`, which also requires `s3:ListBucket` on the bucket ARN. Test with an actual inbound email to verify the prefix-scoped policy. [S3 operation permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html)

If you deferred the subscription, update the stack with `CreateWebhookSubscription=true` and the provider's actual `OpenAgentInboxWebhookUrl` after saving the provider and assigning the policy. This enables the receipt rule and creates the subscription. In SNS **Subscriptions**, check that the subscription has an ARN. OpenAgentInbox verifies the SNS signature and confirms the topic using its AWS credentials. [SNS HTTPS subscription setup](https://docs.aws.amazon.com/sns/latest/dg/sns-http-https-endpoint-as-subscriber.html)

For a new rule set, select it under **SES → Email receiving → Receipt rule sets** and **Set as active** when ready. SES uses one active set per Region. Review your existing MX records before publishing the regional SES MX record. In OpenAgentInbox, set the provider as the domain's receiving provider, verify the domain, and send a test message to an inbox on it. [Activate a receipt rule set](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-receipt-rules-console-walkthrough.html) · [SES MX records](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-mx-record.html)

The lifecycle rule expires source objects after `RetentionDays` days. The bucket is retained when the stack is deleted. Before deleting a stack-owned active rule set, switch SES to the rule set you intend to keep active.

## Optional outbound delivery events

For delivery, bounce, and complaint events, create a separate standard SNS topic in the SES sending Region. Add it as an event destination on the SES configuration set and grant SES `sns:Publish` from that set in the topic policy. Save the configuration set and events topic ARN on the SES provider. Subscribe the provider's existing HTTPS webhook URL to the events topic with SNS raw delivery disabled. Its credentials need `sns:ConfirmSubscription` on the events topic. [SES SNS event destinations](https://docs.aws.amazon.com/ses/latest/dg/event-publishing-add-event-destination-sns.html)

## Validate locally

```sh
cfn-lint --regions us-east-1 us-west-2 eu-west-1 --template template.yaml
```
