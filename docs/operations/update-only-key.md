# Update-only API keys

An update-only key lets a tool such as Siteworthy change the image of the
services you name, and nothing else. Its only write replaces one image and
deploys it. Every other API call is refused, including reads.

## Make a key

Run this as root on the Dokploy server:

```bash
docker exec <dokploy container> \
  node dist-server/create-update-only-key.mjs <name> <applicationId|composeId>...
```

The key is the last line of the output, and it is shown once. The services must
belong to one organization. To change the list, run the command again with the
same name: the new key replaces the old one. A key can also be deleted in your
profile settings, where its access shows as `apiKey:updateOnly`.

The panel and the API can't make these keys. A Dokploy version without this
feature rejects them.

## Change an image

`POST /api/serviceImage.update` with the key in `x-api-key`:

| Field | Value |
| --- | --- |
| `serviceId` | The application's or Compose service's ID |
| `composeService` | The service's name in the Compose file. Leave it out for an application |
| `expectedImage` | The image that Dokploy has now, exactly as it is written there |
| `newImage` | The new image, with a `sha256` digest |

It returns `{ "deploymentId": "..." }`. To go back, send the same request with
the earlier image and its digest.

It refuses:

- a service that is not on the key's list
- a new image without a digest, or from another registry or repository
- a current image other than `expectedImage` (409)
- a service with a deployment that is waiting or running (409)
- an application that Dokploy builds, and a Compose file that comes from Git
- a Compose service that has `build`, that takes its image from a variable or
  an anchor, or whose image another service reuses

In a Compose file only the text of that one image changes. The deployment is
Dokploy's normal one for the whole file, so another service in it can also change
if it has `build`, or if it uses a tag and Dokploy is set to pull images.

## Read the result

`GET /api/serviceImage.status` with `serviceId`, `composeService` for a Compose
file, and optionally `deploymentId`:

```json
{
  "image": "ghcr.io/example/app@sha256:...",
  "deployment": {
    "deploymentId": "...",
    "status": "done",
    "startedAt": "...",
    "finishedAt": "..."
  }
}
```

| Status | Meaning |
| --- | --- |
| `waiting` | In the queue |
| `running` | Being deployed |
| `done` | Dokploy finished the deployment. This does not say that the app is healthy |
| `error` | The deployment failed. `image` is still the new image |
| `cancelled` | Stopped, for example because Dokploy restarted |
| `missing` | Dokploy has no such deployment for this service. It restarted, or its queue was emptied, before the deployment began |

After `error`, `cancelled` or `missing`, the saved image can differ from the one
that runs. Check the container, then send the earlier image to go back.
