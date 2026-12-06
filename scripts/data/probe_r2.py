import os
import json
import sys
import botocore.session
from botocore.config import Config

operation, *args = sys.argv[1:]
if operation == 'lsjson':
    _, path = args
else:
    _, offset, _, count, path = args
bucket, key = path.removeprefix('elevation:').split('/', 1)
client = botocore.session.Session().create_client(
    's3', region_name='auto', endpoint_url=os.environ['RCLONE_CONFIG_ELEVATION_ENDPOINT'],
    aws_access_key_id=os.environ['RCLONE_CONFIG_ELEVATION_ACCESS_KEY_ID'],
    aws_secret_access_key=os.environ['RCLONE_CONFIG_ELEVATION_SECRET_ACCESS_KEY'],
    config=Config(
        connect_timeout=7, read_timeout=8, retries={'total_max_attempts': 2},
        request_checksum_calculation='when_required', response_checksum_validation='when_required',
        s3={'addressing_style': 'path'},
    ),
)
if operation == 'lsjson':
    entry = client.head_object(Bucket=bucket, Key=key)
    print(json.dumps({'Size': entry['ContentLength'], 'IsDir': False}))
else:
    start, size = int(offset), int(count)
    response = client.get_object(Bucket=bucket, Key=key, Range=f'bytes={start}-{start+size-1}')
    body = response['Body'].read(size + 1)
    if len(body) != size:
        raise ValueError(f'Unexpected body size {len(body)} for {size}')
    sys.stdout.buffer.write(body)
