# Stage 8: Migrate to AWS

**Goal:** the whole app runs on AWS, no access keys are stored on any server, and stopping one API instance goes unnoticed by users.

This lesson will cover, in order:

1. **8a. Account and IAM setup**: root MFA, your own IAM user, the AWS CLI, a billing alarm
2. **8b. S3**: a bucket replaces MinIO, and your data is copied over
3. **8c. EC2**: run the API container on an instance with an IAM role and tight security groups
4. **8d. Secrets**: the JWT secret moves to Systems Manager Parameter Store
5. **8e. Application Load Balancer**: replaces nginx, with health checks
6. **8f. Redis**: on EC2 or ElastiCache
7. **8g. Kafka and the consumer**: on EC2 or Amazon MSK
8. **8h. Going further (optional)**: Cognito, Auto Scaling, Terraform or AWS CDK

**Read alongside:** the tutorial’s “Log in JSON” section and its production checklist. Both map onto this stage: production mode turned on, the JWT secret kept in Parameter Store, JSON logs collected by CloudWatch, and the load balancer’s health check pointed at the readiness endpoint.

The full lesson is written once you finish the local stages.

---

[Back to the overview](README.md)
