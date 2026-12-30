// One liblinphone core per process. Commands arrive over stdin while the SIP loop keeps running.
#include <linphone/core.h>
#include <poll.h>
#include <stdio.h>
#include <stdlib.h>
#include <strings.h>
#include <string.h>

static LinphoneCall *active;
static int registered, secure, refusal_test, microphone;

static void registration(LinphoneCore *core, LinphoneAccount *account, LinphoneRegistrationState state,
                         const char *message) {
    registered = state == LinphoneRegistrationOk;
    printf("registration %s %d\n", linphone_registration_state_to_string(state),
           linphone_account_get_error(account));
}

static void changed(LinphoneCore *core, LinphoneCall *call, LinphoneCallState state, const char *message) {
    const LinphoneErrorInfo *info = linphone_call_get_error_info(call);
    printf("call %s %d %d\n", linphone_call_state_to_string(state), linphone_call_get_reason(call),
           info ? linphone_error_info_get_protocol_code(info) : 0);
    if (state == LinphoneCallStateEnd || state == LinphoneCallStateError || state == LinphoneCallStateReleased) {
        if (active == call) {
            active = NULL;
            secure = 0;
        }
        return;
    }
    active = call;
    if (state == LinphoneCallStateIncomingReceived || state == LinphoneCallStateOutgoingInit) {
        const LinphoneAddress *address = linphone_call_get_remote_address(call);
        const char *number = address ? linphone_address_get_username(address) : NULL;
        if (number && *number && strlen(number) <= 15 && strspn(number, "0123456789") == strlen(number)) {
            printf("remote %s\n", number);
        }
    }
    if (state == LinphoneCallStateStreamsRunning) {
        const LinphoneCallParams *params = linphone_call_get_current_params(call);
        const LinphonePayloadType *codec = linphone_call_params_get_used_audio_payload_type(params);
        secure = codec && !strcasecmp(linphone_payload_type_get_mime_type(codec), "PCMU") &&
                 linphone_call_params_get_media_encryption(params) == LinphoneMediaEncryptionSRTP;
        if (!secure || refusal_test) {
            puts("error expected PCMU over SRTP");
            linphone_call_terminate(call);
        } else {
            puts("media PCMU SRTP");
        }
    }
}

static int setup(LinphoneCore *core, LinphoneFactory *factory, const char *ca, const char *record) {
    linphone_core_enable_auto_iterate(core, 0);
    linphone_core_set_use_files(core, !microphone);
    linphone_core_enable_video_capture(core, 0);
    linphone_core_enable_video_display(core, 0);
    linphone_core_enable_echo_cancellation(core, microphone);
    linphone_core_set_max_calls(core, 1);
    linphone_core_set_audio_port(core, -1);
    linphone_core_set_ring(core, NULL);
    linphone_core_set_ringback(core, NULL);
    linphone_core_set_use_rfc2833_for_dtmf(core, 1);
    linphone_core_set_use_info_for_dtmf(core, 0);
    if (*record) linphone_core_set_record_file(core, record);
    linphone_core_set_root_ca(core, ca);
    linphone_core_verify_server_certificates(core, 1);
    linphone_core_verify_server_cn(core, 1);
    linphone_core_enable_ipv6(core, 0);

    LinphoneTransports *ports = linphone_factory_create_transports(factory);
    linphone_transports_set_udp_port(ports, 0);
    linphone_transports_set_tcp_port(ports, 0);
    linphone_transports_set_tls_port(ports, -1);
    int err = linphone_core_set_transports(core, ports);
    linphone_transports_unref(ports);
    LinphoneMediaEncryption mode = refusal_test ? LinphoneMediaEncryptionNone : LinphoneMediaEncryptionSRTP;
    if (err || linphone_core_set_media_encryption(core, mode)) return 1;
    linphone_core_set_media_encryption_mandatory(core, !refusal_test);
    LinphoneCoreCbs *callbacks = linphone_factory_create_core_cbs(factory);
    linphone_core_cbs_set_call_state_changed(callbacks, changed);
    linphone_core_cbs_set_account_registration_state_changed(callbacks, registration);
    linphone_core_add_callbacks(core, callbacks);
    linphone_core_cbs_unref(callbacks);
    if (linphone_core_start(core)) return 1;
    if (microphone) {
        const LinphoneAudioDevice *input = linphone_core_get_default_input_audio_device(core);
        const LinphoneAudioDevice *output = linphone_core_get_default_output_audio_device(core);
        if (!input || !output) {
            fprintf(stderr, "Check the Mac input and output devices.\n");
            return 1;
        }
        fprintf(stderr, "Audio: %s → %s\n", linphone_audio_device_get_device_name(input),
                linphone_audio_device_get_device_name(output));
    }
    bctbx_list_t *codecs = linphone_core_get_audio_payload_types(core);
    for (bctbx_list_t *p = codecs; p; p = p->next) {
        const char *name = linphone_payload_type_get_mime_type(p->data);
        linphone_payload_type_enable(p->data, !strcasecmp(name, "PCMU"));
        linphone_payload_type_unref(p->data);
    }
    bctbx_list_free(codecs);
    linphone_core_set_network_reachable(core, 1);
    return 0;
}

static int connect_account(LinphoneCore *core, LinphoneFactory *f, const char *user, const char *host,
                           const char *password) {
    char uri[256];
    LinphoneAuthInfo *auth = linphone_factory_create_auth_info(f, user, NULL, password, NULL, NULL, host);
    linphone_core_add_auth_info(core, auth);
    linphone_auth_info_unref(auth);
    LinphoneAccountParams *params = linphone_core_create_account_params(core);
    snprintf(uri, sizeof(uri), "sip:%s@%s", user, host);
    LinphoneAddress *identity = linphone_factory_create_address(f, uri);
    snprintf(uri, sizeof(uri), "sip:%s:5061;transport=tls", host);
    LinphoneAddress *server = linphone_factory_create_address(f, uri);
    if (!identity || !server || linphone_account_params_set_identity_address(params, identity) ||
        linphone_account_params_set_server_address(params, server)) return 1;
    linphone_address_unref(identity);
    linphone_address_unref(server);
    linphone_account_params_enable_register(params, 1);
    LinphoneAccount *account = linphone_core_create_account(core, params);
    linphone_account_params_unref(params);
    if (!account || linphone_core_add_account(core, account)) return 1;
    linphone_core_set_default_account(core, account);
    linphone_account_unref(account);
    return 0;
}

static int command(LinphoneCore *core, const char *host, const char *line) {
    if (refusal_test && strcmp(line, "dial 600") && strcmp(line, "status")) return -1;
    if (!strcmp(line, "status")) return 0;
    if (!strcmp(line, "hangup")) return active ? linphone_call_terminate(active) : 0;
    if (!strncmp(line, "dial ", 5) && registered && !active) {
        char uri[256];
        snprintf(uri, sizeof(uri), "sip:%s@%s:5061;transport=tls", line + 5, host);
        return linphone_core_invite(core, uri) ? 0 : -1;
    }
    if (!active) return -1;
    if (!strcmp(line, "accept")) return linphone_call_accept(active);
    if (!strcmp(line, "reject")) return linphone_call_decline(active, LinphoneReasonDeclined);
    if (!strcmp(line, "busy")) return linphone_call_decline(active, LinphoneReasonBusy);
    if (!secure) return -1;
    if (!strncmp(line, "dtmf ", 5)) return linphone_call_send_dtmf(active, line[5]);
    if (!strncmp(line, "play ", 5)) {
        LinphonePlayer *player = linphone_call_get_player(active);
        if (!player) return -1;
        linphone_player_close(player);
        if (linphone_player_open(player, line + 5)) return -1;
        return linphone_player_start(player);
    }
    return -1;
}

int main(int argc, char **argv) {
    if (argc != 7 && argc != 8) return 2;
    refusal_test = argc == 8 && !strcmp(argv[7], "verify-rtp-refusal");
    microphone = argc == 8 && !strcmp(argv[7], "microphone");
    if (microphone && *argv[4]) return 2;
    setvbuf(stdin, NULL, _IONBF, 0);
    setvbuf(stdout, NULL, _IOLBF, 0);
    char line[4096];
    if (!fgets(line, sizeof(line), stdin)) return 2;
    line[strcspn(line, "\r\n")] = 0;
    linphone_logging_service_set_log_level(linphone_logging_service_get(), LinphoneLogLevelFatal);
    LinphoneFactory *factory = linphone_factory_get();
    linphone_factory_set_top_resources_dir(factory, argv[6]);
    linphone_factory_set_data_dir(factory, argv[5]);
    linphone_factory_set_config_dir(factory, argv[5]);
    linphone_factory_set_cache_dir(factory, argv[5]);
    LinphoneCore *core = linphone_factory_create_core_3(factory, NULL, NULL, NULL);
    if (!core || setup(core, factory, argv[3], argv[4]) ||
        connect_account(core, factory, argv[1], argv[2], line)) return 1;
    struct pollfd input = { .fd = 0, .events = POLLIN };
    for (;;) {
        linphone_core_iterate(core);
        if (poll(&input, 1, 10) <= 0) continue;
        if (!fgets(line, sizeof(line), stdin)) break;
        line[strcspn(line, "\r\n")] = 0;
        if (!strcmp(line, "quit")) break;
        int rc = command(core, argv[2], line);
        int state = active ? linphone_call_get_state(active) : LinphoneCallStateIdle;
        printf("reply %d %d %d %d\n", rc, registered, state, secure);
    }
    linphone_core_stop(core);
    linphone_core_unref(core);
    return 0;
}
