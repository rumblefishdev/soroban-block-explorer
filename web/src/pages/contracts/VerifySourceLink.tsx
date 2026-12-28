import OpenInNewIcon from '@mui/icons-material/OpenInNew';
import { Link, Tooltip } from '@mui/material';

/** Takes the author of a contract without a verified source to the verifier's
 *  submission form (task 0697). */
export function VerifySourceLink() {
  return (
    <Tooltip
      title="Is this your contract? Submit its source code for verification at BlockSmith."
      describeChild
    >
      <Link
        href="https://sv.blocksmith.co/verify"
        target="_blank"
        rel="noopener noreferrer"
        variant="bodySmMedium"
        sx={(theme) => ({
          display: 'inline-flex',
          alignItems: 'center',
          gap: 0.5,
          color: theme.palette.text.primary,
        })}
      >
        Verify source code
        <OpenInNewIcon sx={{ fontSize: 14 }} />
      </Link>
    </Tooltip>
  );
}
