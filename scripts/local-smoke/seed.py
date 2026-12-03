import boto3, json
kw = dict(region_name="us-east-1", endpoint_url="http://127.0.0.1:5000")
ddb = boto3.client("dynamodb", **kw)
ddb.create_table(TableName="idp-provision-jobs-dev", KeySchema=[{"AttributeName": "job_id", "KeyType": "HASH"}],
                 AttributeDefinitions=[{"AttributeName": "job_id", "AttributeType": "S"}], BillingMode="PAY_PER_REQUEST")
boto3.client("secretsmanager", **kw).create_secret(Name="/idp/dev/platform-api", SecretString=json.dumps({"cognito_user_pool_id": "x"}))
role = boto3.client("iam", **kw).create_role(RoleName="cb", AssumeRolePolicyDocument="{}")["Role"]["Arn"]
cb = boto3.client("codebuild", **kw)
for p in ("idp-cdk-deploy", "idp-cdk-destroy"):
    cb.create_project(name=p, source={"type": "S3", "location": "idp-artifacts/cdk.zip"}, artifacts={"type": "NO_ARTIFACTS"},
                      environment={"type": "LINUX_CONTAINER", "image": "aws/codebuild/standard:7.0", "computeType": "BUILD_GENERAL1_SMALL"},
                      serviceRole=role)
print("seeded: table, secret, 2 codebuild projects")
