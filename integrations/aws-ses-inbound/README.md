# Amazon SES inbound integration

[template.yaml](template.yaml) creates a private, encrypted S3 bucket for raw MIME, a receipt rule, an SNS topic with an HTTPS subscription, and a least-privilege policy for OpenAgentInbox. Deploy the stack in the same AWS Region as your verified SES domain. [SES receiving prerequisites](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-setting-up.html)

## Deploy the stack

1. Choose a CloudFormation stack name and create the SES inbound connection in OpenAgentInbox. Set the AWS Region and use `arn:aws:sns:<region>:<account-id>:<stack-name>-inbound` as the Topic ARN in the standard AWS partition. Named SES connections require an explicit AWS access key ID and secret. If the stack will create your first credentials, use `pending-setup` in both key fields, leave the connection unassigned, and use the deferred subscription in step 2. Copy the connection's public HTTPS webhook URL, which ends in `/webhooks/inbound/ses/<connectionId>`.
2. Deploy the template in the CloudFormation console or with the CLI. Leave `CreateWebhookSubscription=true` if the connection already uses credentials authorized for `sns:ConfirmSubscription` on the topic ARN. For a first-time IAM setup, deploy with `CreateWebhookSubscription=false` and enable the subscription after configuring the connection below.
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
    OpenAgentInboxWebhookUrl=https://inbox.example.com/webhooks/inbound/ses/CONNECTION_ID
```

## Configure OpenAgentInbox

| CloudFormation output | Where it goes |
| --- | --- |
| `BucketName` | SES inbound S3 bucket field |
| `ObjectPrefix` | SES inbound S3 object prefix field |
| `TopicArn` | SES inbound SNS topic ARN field |
| `ReadPolicyArn` | Attach to the IAM principal for the connection's AWS credentials |

Set the connection's AWS Region to the stack Region and replace any placeholder key fields. If you set `CreateIamUser=true`, create an access key for the user identified by `ReaderUserName` and configure it in the connection. Otherwise attach `ReadPolicyArn` to the IAM principal for the credentials you supply. CloudFormation creates the user and policy while you manage the access keys. [AWS access key management](https://docs.aws.amazon.com/IAM/latest/UserGuide/id_credentials_access-keys.html)

The policy can read raw MIME only under the configured bucket prefix and confirm subscriptions to the inbound SNS topic. The app's optional bucket probe uses `HeadBucket`, which also requires `s3:ListBucket` on the bucket ARN. Test with an actual inbound email to verify the prefix-scoped policy. [S3 operation permissions](https://docs.aws.amazon.com/AmazonS3/latest/userguide/using-with-s3-policy-actions.html)

If you created the stack with `CreateWebhookSubscription=false`, update it with `CreateWebhookSubscription=true` after saving the connection and assigning the policy. This enables the receipt rule and creates the subscription. Keep the existing parameters, including the receipt rule set choice. On the SNS **Subscriptions** page, check that the subscription has an ARN. OpenAgentInbox verifies the SNS signature and confirms the topic using its AWS credentials. [SNS HTTPS subscription setup](https://docs.aws.amazon.com/sns/latest/dg/sns-http-https-endpoint-as-subscriber.html)

For a newly created rule set, select it under **SES → Email receiving → Receipt rule sets** and **Set as active** when you are ready to receive mail. SES uses one active set per Region, so coordinate activation with existing mail routing. Publish the regional SES MX record after reviewing your current MX setup. Assign the connection to the target inbox and send a test email. [Activate a receipt rule set](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-receipt-rules-console-walkthrough.html) · [SES MX records](https://docs.aws.amazon.com/ses/latest/dg/receiving-email-mx-record.html)

The lifecycle rule expires source objects after `RetentionDays` days. The bucket is retained when the stack is deleted. Before deleting a stack-owned active rule set, switch SES to the rule set you intend to keep active.

## Optional outbound delivery events

For delivery, bounce, and complaint events, create a separate standard SNS topic in the SES sending Region. Add it as an event destination on the outbound SES configuration set and grant SES `sns:Publish` from that configuration set in the topic policy. Save the configuration set and topic ARN on an OpenAgentInbox SES outbound connection. Subscribe its `/webhooks/inbound/ses/<outboundConnectionId>` URL over HTTPS with SNS raw delivery disabled. The outbound credential must have `sns:ConfirmSubscription` on the outbound topic. [SES SNS event destinations](https://docs.aws.amazon.com/ses/latest/dg/event-publishing-add-event-destination-sns.html)

## Validate locally

```sh
cfn-lint --regions us-east-1 us-west-2 eu-west-1 --template template.yaml
```
