"""OneMap login shared by the data scripts. Since Nov 2026 OneMap search needs a token (valid 3 days),
issued for ONEMAP_EMAIL + ONEMAP_EMAIL_PASSWORD from the environment or .env."""
import json
import os
import urllib.request

ENV_PATH = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '.env')
TOKEN_URL = 'https://www.onemap.gov.sg/api/auth/post/getToken'
_token = None


class OneMapAuthError(Exception):
    """No usable OneMap login: every lookup would fail, so stop instead of retrying."""


def _setting(name):
    value = os.environ.get(name)
    if not value and os.path.exists(ENV_PATH):
        with open(ENV_PATH) as f:
            for line in f:
                if line.startswith(name + '='):
                    value = line.split('=', 1)[1].strip().strip('"\'')
    return value


def auth_headers():
    """Request headers for OneMap search; logs in once per run."""
    global _token
    if not _token:
        email, password = _setting('ONEMAP_EMAIL'), _setting('ONEMAP_EMAIL_PASSWORD')
        if not email or not password:
            raise OneMapAuthError('ONEMAP_EMAIL / ONEMAP_EMAIL_PASSWORD are not set')
        req = urllib.request.Request(TOKEN_URL, data=json.dumps({'email': email, 'password': password}).encode(),
                                     headers={'Content-Type': 'application/json', 'User-Agent': 'WorthIt/1.0'})
        try:
            with urllib.request.urlopen(req, timeout=20) as resp:
                _token = json.loads(resp.read())['access_token']
        except Exception as e:
            raise OneMapAuthError(f'OneMap login failed: {e}') from None
    return {'Authorization': _token, 'User-Agent': 'WorthIt/1.0'}


def warn(message):
    """Print a warning; on GitHub Actions it also shows on the run's summary page."""
    print(f"::warning::{message}" if os.environ.get('GITHUB_ACTIONS') else f"   ⚠️  {message}")
