"""R2 access shared by archive transfers and raster importers."""

import base64

from botocore.config import Config
from botocore.exceptions import ClientError

from r2_release import ReleaseError, r2_credentials
from transfer_glo30_archive import BUCKET


CLIENT_CONFIG = Config(
    connect_timeout=15, read_timeout=90, max_pool_connections=8,
    retries={"mode": "standard", "total_max_attempts": 8},
    s3={"addressing_style": "path"},
)


def r2_client(session, *, connections=8):
    endpoint, access_key, secret_key = r2_credentials()
    return session.create_client(
        "s3", region_name="auto", endpoint_url=endpoint, aws_access_key_id=access_key,
        aws_secret_access_key=secret_key, config=CLIENT_CONFIG.merge(Config(
            max_pool_connections=connections, request_checksum_calculation="when_required", response_checksum_validation="when_required",
        )),
    )


def read_remote(operation, key):
    try:
        return operation(Bucket=BUCKET, Key=key)
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] == 404:
            return None
        raise


def put_immutable(client, key, content, length, digest, content_type, metadata=None):
    try:
        result = client.put_object(
            Bucket=BUCKET, Key=key, Body=content, ContentLength=length,
            ContentMD5=base64.b64encode(digest).decode("ascii"),
            ContentType=content_type, Metadata=metadata or {}, IfNoneMatch="*",
        )
    except ClientError as error:
        if error.response["ResponseMetadata"]["HTTPStatusCode"] != 412:
            raise
        # A previous attempt can commit before the client receives its response.
        result = client.head_object(Bucket=BUCKET, Key=key)
    if result.get("ETag", "").strip('"') != digest.hex():
        raise ReleaseError(f"R2 object contents differ at {key}.")
