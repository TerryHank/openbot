### Added

- Custom providers can run through DeepSeek Harness over ACP when the host sets `DSH_CLI`. Each endpoint has its own state directory, models, reasoning settings and request headers. Listing saved models does not start the runtime. New joined clients use an optional endpoint API; older clients keep their original provider list.
