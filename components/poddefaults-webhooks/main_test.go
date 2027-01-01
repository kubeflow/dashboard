package main

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"

	settingsapi "github.com/kubeflow/dashboard/components/poddefaults-webhooks/pkg/apis/settings/v1alpha1"
	v1 "k8s.io/api/admission/v1"
	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

func TestMergeMapBad(t *testing.T) {
	for _, test := range []struct {
		name     string
		existing map[string]string
		defaults map[string]string
	}{
		{
			"Conflicting annotation",
			map[string]string{"foo": "bar"},
			map[string]string{"foo": "buz"},
		},
	} {
		if _, err := mergeMap(test.existing, []*map[string]string{&test.defaults}); err == nil {
			t.Fatal("Expected error but got none")
		}
	}
}

func TestMergeMapGood(t *testing.T) {
	for _, test := range []struct {
		name     string
		existing map[string]string
		defaults map[string]string
		out      map[string]string
	}{
		{
			"Add annotation",
			map[string]string{"foo": "bar"},
			map[string]string{"baz": "bux"},
			map[string]string{
				"foo": "bar",
				"baz": "bux",
			},
		},
		{
			"Add nothing",
			map[string]string{"foo": "bar"},
			map[string]string{},
			map[string]string{
				"foo": "bar",
			},
		},
		{
			"Same k/v in annotations",
			map[string]string{"foo": "bar"},
			map[string]string{"foo": "bar"},
			map[string]string{
				"foo": "bar",
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			out, err := mergeMap(test.existing, []*map[string]string{&test.defaults})
			if err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(out, test.out) {
				t.Fatalf("%#v\n  Not Equals:\n%#v", out, test.out)
			}
		})
	}
}

func newTrue() *bool {
	b := true
	return &b
}

func TestApplyPodDefaultsOnPod(t *testing.T) {
	for _, test := range []struct {
		name        string
		in          *corev1.Pod
		podDefaults []*settingsapi.PodDefault
		out         *corev1.Pod
	}{
		{
			"Add Annotations",
			&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Annotations: map[string]string{"foo": "bar"},
				},
			},
			[]*settingsapi.PodDefault{
				{
					Spec: settingsapi.PodDefaultSpec{
						Annotations:                  map[string]string{"baz": "bux"},
						ServiceAccountName:           "some-service-account",
						AutomountServiceAccountToken: newTrue(),
					},
				},
			},
			&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Annotations: map[string]string{
						"foo": "bar",
						"baz": "bux",
						"poddefault.admission.kubeflow.org/poddefault-": "",
					},
					Labels: map[string]string{},
				},
				Spec: corev1.PodSpec{
					ServiceAccountName:           "some-service-account",
					AutomountServiceAccountToken: newTrue(),
				},
			},
		}, {
			"Same k/v",
			&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Annotations: map[string]string{"foo": "bar"},
				},
			},
			[]*settingsapi.PodDefault{
				{
					Spec: settingsapi.PodDefaultSpec{
						Annotations: map[string]string{"foo": "bar"},
					},
				},
			},
			&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Annotations: map[string]string{
						"foo": "bar",
						"poddefault.admission.kubeflow.org/poddefault-": "",
					},
					Labels: map[string]string{},
				},
			},
		}, {
			"Add tolerations",
			&corev1.Pod{
				Spec: corev1.PodSpec{
					Tolerations: []corev1.Toleration{
						{
							Key:      "oldToleration",
							Operator: "Exists",
							Effect:   "NoSchedule",
						},
					},
				},
			},
			[]*settingsapi.PodDefault{
				{
					Spec: settingsapi.PodDefaultSpec{
						Tolerations: []corev1.Toleration{
							{
								Key:      "newToleration",
								Operator: "Equal",
								Value:    "foo",
								Effect:   "NoSchedule",
							},
						},
					},
				},
			},
			&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Annotations: map[string]string{
						"poddefault.admission.kubeflow.org/poddefault-": "",
					},
					Labels: map[string]string{},
				},
				Spec: corev1.PodSpec{
					Tolerations: []corev1.Toleration{
						{
							Key:      "oldToleration",
							Operator: "Exists",
							Effect:   "NoSchedule",
						},
						{
							Key:      "newToleration",
							Operator: "Equal",
							Value:    "foo",
							Effect:   "NoSchedule",
						},
					},
				},
			},
		}, {
			"Add init containers",
			&corev1.Pod{
				Spec: corev1.PodSpec{
					Containers: []corev1.Container{},
				},
			},
			[]*settingsapi.PodDefault{
				{
					Spec: settingsapi.PodDefaultSpec{
						InitContainers: []corev1.Container{
							corev1.Container{
								Command: []string{
									"cmd1",
								},
								Args: []string{
									"arg1",
									"arg2",
								},
								Image: "nginx",
								Name:  "test initcontainer and sidecar",
							},
						},
					},
				},
			},
			&corev1.Pod{
				ObjectMeta: metav1.ObjectMeta{
					Annotations: map[string]string{
						"poddefault.admission.kubeflow.org/poddefault-": "",
					},
					Labels: map[string]string{},
				},
				Spec: corev1.PodSpec{
					InitContainers: []corev1.Container{
						corev1.Container{
							Command: []string{
								"cmd1",
							},
							Args: []string{
								"arg1",
								"arg2",
							},
							Image: "nginx",
							Name:  "test initcontainer and sidecar",
						},
					},
				},
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			if err := safeToApplyPodDefaultsOnPod(test.in, test.podDefaults); err != nil {
				t.Fatal(err)
			}
			applyPodDefaultsOnPod(test.in, test.podDefaults)
			if reflect.DeepEqual(test.in, test.out) {
				t.Fatalf("%#v\n  Not Equals:\n%#v", test.in, test.out)
			}
		})
	}

}

func TestSetCommandAndArgs(t *testing.T) {
	commandOne := []string{
		"cmd1",
	}
	argsOne := []string{
		"arg1",
		"arg2",
	}
	commandTwo := []string{
		"cmd2",
	}
	argsTwo := []string{
		"arg3",
		"arg4",
	}
	for _, test := range []struct {
		name        string
		in          *corev1.Container
		podDefaults []*settingsapi.PodDefault
		out         *corev1.Container
	}{
		{
			name: "Set command and args",
			in:   &corev1.Container{},
			podDefaults: []*settingsapi.PodDefault{
				{
					ObjectMeta: metav1.ObjectMeta{
						Name: "test-pod-default",
					},
					Spec: settingsapi.PodDefaultSpec{
						Command: commandOne,
						Args:    argsOne,
					},
				},
			},
			out: &corev1.Container{
				Command: commandOne,
				Args:    argsOne,
			},
		},
		{
			name: "Do not overwrite command and args in case they are already set",
			in: &corev1.Container{
				Command: commandTwo,
				Args:    argsTwo,
			},
			podDefaults: []*settingsapi.PodDefault{
				{
					ObjectMeta: metav1.ObjectMeta{
						Name: "test-pod-default",
					},
					Spec: settingsapi.PodDefaultSpec{
						Command: commandOne,
						Args:    argsOne,
					},
				},
			},
			out: &corev1.Container{
				Command: commandTwo,
				Args:    argsTwo,
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			setCommandAndArgs(test.in, test.podDefaults)
			if !reflect.DeepEqual(test.in, test.out) {
				t.Fatalf("%#v\n  Not Equals:\n%#v", test.in, test.out)
			}
		})
	}
}

func TestServeNilAdmissionRequest(t *testing.T) {
	tests := []struct {
		name string
		body string
	}{
		{
			name: "empty body",
			body: "",
		},
		{
			name: "malformed JSON body",
			body: "{invalid",
		},
		{
			name: "AdmissionReview without request field",
			body: `{"apiVersion":"admission.k8s.io/v1","kind":"AdmissionReview"}`,
		},
	}

	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodPost, "/apply-poddefault", strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			rr := httptest.NewRecorder()

			serveMutatePods(rr, req)

			var review v1.AdmissionReview
			if err := json.Unmarshal(rr.Body.Bytes(), &review); err != nil {
				t.Fatalf("expected valid AdmissionReview JSON response, got error: %v", err)
			}
			if review.Response == nil {
				t.Fatal("expected non-nil AdmissionResponse")
			}
			if review.Response.Allowed {
				t.Fatal("expected Allowed to be false")
			}
			if review.Response.Result == nil || review.Response.Result.Message == "" {
				t.Fatal("expected non-empty error message in AdmissionResponse.Result")
			}
		})
	}
}

func TestMutatePodsNilRequest(t *testing.T) {
	resp := mutatePods(v1.AdmissionReview{})
	if resp == nil {
		t.Fatal("expected non-nil AdmissionResponse")
	}
	if resp.Allowed {
		t.Fatal("expected Allowed to be false")
	}
	if resp.Result == nil || resp.Result.Message == "" {
		t.Fatal("expected non-empty error message in AdmissionResponse.Result")
	}
}
